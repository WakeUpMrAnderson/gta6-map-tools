#!/usr/bin/env node
// Build out/viewer/catalog.json: every game/map advertised by the sitemap,
// with a per-GAME cover image, a measured download size, and the local build
// status the hub shows.
//
// Sizes are exact or absent: ready maps are measured on disk; unmirrored maps
// read the CDN-census index (lib/size.mjs, census-size.mjs). The old
// location-count estimate is gone -- it missed by 9-12x (BACKLOG section 4).
//
// Cover images: the site's own game-card markup uses
// `v2/assets/prod/games/<game>/gamecard.jpg`. `preview.jpg` is the MAP/hero
// preview, not the game cover, so it is only a last resort here.
//
// --offline (BACKLOG 2a): build from the caches as they are, whatever their
// age, and never touch the network. A fetch-kill is armed before any work so
// an accidental request crashes loudly instead of being absorbed by a
// retry/catch -- a clean exit is therefore a proof of zero requests. Covers
// reuse thumbnails-v2.json as-is (they are resolved urls, no byte files), and
// a missing sitemap/maps-api cache is a hard error: refuse rather than build
// a stub catalog.
//
// Sitemap-lag merge (the 2026-11-07 investigation): the sitemap is the
// per-map ground truth for the games it lists, but it LAGS brand-new
// releases -- Ocarina of Time shipped 2026-11-05 with live maps on
// mapgenie.io and was still absent from sitemap.xml two days later, so every
// catalog rebuild stayed blind to it. The maps API knows a game the moment
// it ships, and its unlisted extras are exactly the five legacy sister-domain
// games (rdr2, fallout76, division2, gta5, fallout-4 -- own domains,
// deliberately absent from the mapgenie.io sitemap), so
// `domain === 'mapgenie.io'` is the game-level admission rule
// (mergeApiGames below). Per-map truth for sitemap-listed games stays the
// sitemap; WIP maps are kept because the game that exposed the lag shipped
// with WIP-only maps.
//
// --covers (BACKLOG 2b): re-probe EVERY game's cover -- all four candidate
// paths, GET not HEAD, the CDN 403s HEAD -- and rewrite thumbnails-v2.json in
// place. Sequential (one game at a time) at the spec's 150 ms between games,
// so the run takes minutes for 263 games; the cache is therefore rewritten
// atomically after every game, and a cancelled or killed run keeps exactly
// the entries probed so far. A probe that fails on all four candidates leaves
// the existing entry untouched. Afterwards the --offline rebuild runs
// in-process (the 2a feature, fetch killed) so catalog.json picks up the new
// urls, and a COVERS-SUMMARY line reports probed/refreshed/kept/failed.
import { fetchWithRetry, pmap, sleep } from '../lib/http.mjs';
import { outPath } from '../lib/paths.mjs';
import { readFile, mkdir, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { dirBytes } from '../lib/storage.mjs';
import { MAPS } from '../lib/maps.mjs';
import { loadIndex, catalogSize } from '../lib/size.mjs';
import { parseHomeSort, seriesByGameId, nextDiscoveredAt, featuredCompare } from '../lib/catalog.mjs';

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
// Armed at import time, before buildCatalog() can run, so even module side
// effects cannot reach the network. Guarded by isMain because importers
// (measure-all, sweep, build-viewer-data) run online and must keep the real
// fetch -- only this script's own CLI run may pass --offline.
const OFFLINE = isMain && process.argv.includes('--offline');
if (OFFLINE) {
  // Thrown synchronously: an unexpected caller sees the error immediately,
  // before any socket can open.
  globalThis.fetch = () => { throw new Error('offline: network disabled'); };
}

const SITEMAP_URL = 'https://mapgenie.io/sitemap.xml';
const SITEMAP_CACHE = outPath('.cache', 'sitemap.xml');
const MAPS_API = 'https://mapgenie.io/api/v1/maps';
const MAPS_API_CACHE = outPath('.cache', 'maps-api.json');
// The homepage carries the site's own games-list sort data -- featured-order
// ranks and the seriesGroups literal -- which the maps API does NOT (its
// game.order disagrees with the site's featured order on every game;
// measured 2026-11-22, see lib/catalog.mjs). Enhancement source, not ground
// truth: a missing cache or changed markup degrades to name order, never
// fatal -- unlike the sitemap/maps-api caches.
const HOME_URL = 'https://mapgenie.io/';
const HOME_CACHE = outPath('.cache', 'home.html');
const CACHE_TTL = 6 * 60 * 60 * 1000;
// v2: the old cache is full of map previews; never reuse it.
const THUMB_CACHE = outPath('viewer', 'thumbnails-v2.json');
const OUT_PATH = outPath('viewer', 'catalog.json');
const MEDIA = 'https://media.mapgenie.io/';
const MAP_RE = /^https?:\/\/mapgenie\.io\/([a-z0-9-]+)\/maps\/([a-z0-9-]+)$/;

const GAME_NAMES = {
  'hollow-knight': 'Hollow Knight',
  'yakuza-0': 'Yakuza 0',
  'onimusha-way-of-the-sword': 'Onimusha: Way of the Sword',
  'hollow-knight-silksong': 'Hollow Knight: Silksong',
  'control-resonant': 'Control: Resonant',
  'the-blood-of-dawnwalker': 'The Blood of Dawnwalker',
};
const ROMAN = { ii: 'II', iii: 'III', iv: 'IV', v: 'V', vi: 'VI', vii: 'VII', viii: 'VIII' };

function gameName(id) {
  if (GAME_NAMES[id]) return GAME_NAMES[id];
  return id.split('-').map((w) => ROMAN[w] || (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

// `offline` defaults to the module-level flag so the exported helpers keep
// their plain-call behavior (sweep.mjs and measure-all.mjs call them online);
// buildCatalog threads its own flag down so --covers can compose the offline
// rebuild in-process after its probes.
async function cached(url, file, offline = OFFLINE) {
  if (offline) {
    // The cache is the only source, stale or not; a missing one is fatal so
    // the run cannot quietly degrade into a stub catalog.
    try {
      return await readFile(file, 'utf8');
    } catch {
      throw new Error(`${url} unavailable and no cache at ${file}`);
    }
  }

  try {
    const st = await stat(file);
    if (Date.now() - st.mtimeMs < CACHE_TTL) return await readFile(file, 'utf8');
  } catch {}

  try {
    const r = await fetchWithRetry(url);
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, text);
    return text;
  } catch (err) {
    try {
      const text = await readFile(file, 'utf8');
      console.warn(`${url} failed (${err.message}); using cached copy`);
      return text;
    } catch {
      throw new Error(`${url} unavailable and no cache at ${file}`);
    }
  }
}

// GET, not HEAD: the media CDN answers 403 to HEAD even for existing keys.
async function probe(url) {
  try {
    const r = await fetchWithRetry(url, { retries: 1 });
    await r.arrayBuffer().catch(() => {});
    return r.status === 200;
  } catch {
    return false;
  }
}

async function gameCover(gameId) {
  for (const rel of [
    `v2/assets/prod/games/${gameId}/gamecard.jpg`,
    `v2/assets/prod/games/${gameId}/v2/gamecard.jpg`,
    `v2/assets/prod/games/${gameId}/logo-512.png`,
    `v2/assets/prod/games/${gameId}/preview.jpg`,
  ]) {
    const url = MEDIA + rel;
    if (await probe(url)) return url;
  }
  return null;
}

// Authoritative fallback for the few games the parallel probe could not resolve.
async function pageCover(gameId) {
  try {
    const r = await fetchWithRetry(`https://mapgenie.io/${gameId}`, { retries: 1 });
    const html = await r.text();
    const card = html.match(/class="card-img-top game-card-img"[^>]*src="([^"]+)"/i);
    if (card) return card[1];
    const og = html.match(/<meta property="og:image" content="([^"]+)"/i);
    return og ? og[1] : null;
  } catch {
    return null;
  }
}

// Human age from mtime for the SOURCES line: '6h', '12m', '3d', or 'missing'.
function cacheAge(file) {
  return stat(file).then((st) => {
    const min = Math.floor((Date.now() - st.mtimeMs) / 60000);
    if (min < 60) return `${min}m`;
    const hours = Math.floor(min / 60);
    if (hours < 48) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  }).catch(() => 'missing');
}

// dirBytes moved to src/lib/storage.mjs (BACKLOG 8): the server's storage
// route shares this exact walker, so the drawer's numbers and the catalog's
// measured sizes can never drift apart.

// The maps API list, cached 6h. Shared with census-size.mjs and lib/sweep.mjs,
// which need map ids to reach /api/v1/maps/<id> and /api/v1/maps/<id>/data.
export async function mapsApiList(offline = OFFLINE) {
  return cached(MAPS_API, MAPS_API_CACHE, offline);
}

/**
 * Every `game/slug` key the sitemap advertises, in document order, deduped.
 * The ground truth for "does a map exist" (the maps API list also carries
 * unlisted maps). Key STRINGS, not {game, slug} objects: `game/slug` is the
 * canonical key form of MAPS and the size index alike, so callers can index
 * registries and location maps by the raw entry (measure-all.mjs's skip
 * decision and the sweep's smoke-target picker both do). Exported since
 * measure-all.mjs enumerates the same keys for its sweep -- one parser, not
 * two that can drift.
 */
export async function sitemapMaps(offline = OFFLINE) {
  const xml = await cached(SITEMAP_URL, SITEMAP_CACHE, offline);
  const seen = new Set();
  const out = [];
  for (const m of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)) {
    const hit = MAP_RE.exec(m[1].split('?')[0]);
    if (!hit) continue;
    const key = `${hit[1]}/${hit[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

// The maps API list, parsed once: `locations` keeps the exact contract the
// old locationsByMap had (`game/slug` -> locations_count, every API entry),
// `games` is the per-game index the sitemap-lag merge needs (title/domain/
// status plus every map slug with its enabled/available flags). A parse
// failure offline stays fatal -- the documented offline contract: refuse,
// don't stub.
async function apiIndex(offline = OFFLINE) {
  const locations = new Map();
  const games = new Map();
  try {
    const list = JSON.parse(await mapsApiList(offline));
    for (const m of list) {
      let game = m.game;
      if (typeof game === 'string') { try { game = JSON.parse(game); } catch { game = null; } }
      if (!game?.slug || !m.slug) continue;
      locations.set(`${game.slug}/${m.slug}`, m.locations_count ?? 0);
      let g = games.get(game.slug);
      if (!g) {
        // id + releaseDate feed the sort fields (lib/catalog.mjs): the API's
        // game id keys the homepage's featured-order/series data, and
        // mapgenie_release_date is the site's Latest sort value (its card
        // release-date span matched it to the epoch on every game checked).
        g = { id: typeof game.id === 'number' ? game.id : null, title: game.title ?? null, domain: game.domain ?? null, status: game.status ?? null, releaseDate: game.mapgenie_release_date ?? null, maps: [] };
        games.set(game.slug, g);
      }
      g.maps.push({ slug: m.slug, enabled: m.enabled === true, available: m.available === true });
    }
  } catch (err) {
    if (offline) throw err;   // the documented offline contract: refuse, don't stub
    console.warn('map list unavailable (' + err.message + '); the locations field will read null');
  }
  return { locations, games };
}

/**
 * The sitemap-lag merge: which maps-API games must be ADDED to a catalog
 * whose `byGame` was built from the sitemap. A game is added only when it is
 * absent from the sitemap entirely (per-map truth for listed games stays the
 * sitemap -- unlisted maps of listed games are never promoted), hosted on
 * mapgenie.io itself (the API's sister-domain extras are deliberately
 * unlisted upstream), AVAILABLE, and carries at least one enabled+available
 * map. WIP maps are kept: the game that exposed the lag shipped with
 * WIP-only maps. Pure -- the test suite pins the rule without network.
 * Returns Map<gameSlug, { title, slugs: Set<mapSlug> }>.
 */
export function mergeApiGames(byGame, apiGames) {
  const merged = new Map();
  for (const [slug, g] of apiGames) {
    if (byGame.has(slug)) continue;
    if (g.domain !== 'mapgenie.io') continue;
    if (g.status && g.status !== 'AVAILABLE') continue;
    const slugs = new Set(g.maps.filter((m) => m.enabled && m.available).map((m) => m.slug));
    if (!slugs.size) continue;
    merged.set(slug, { title: g.title, slugs });
  }
  return merged;
}

export async function buildCatalog(opts = {}) {
  // opts.offline lets a caller (--covers below) compose the offline rebuild
  // in-process; a plain CLI run stays online unless --offline was passed.
  const offline = opts.offline ?? OFFLINE;
  const { locations, games: apiGames } = await apiIndex(offline);
  const sizeIndex = await loadIndex();

  const byGame = new Map();
  // game/slug key strings -> the by-game regroup this builder needs. MAP_RE
  // guarantees both halves are [a-z0-9-]+, so the first '/' is the only split.
  for (const key of await sitemapMaps(offline)) {
    const slash = key.indexOf('/');
    const game = key.slice(0, slash);
    if (!byGame.has(game)) byGame.set(game, new Set());
    byGame.get(game).add(key.slice(slash + 1));
  }

  // Sitemap-lag merge: API-only games the sitemap has not picked up yet join
  // the universe here, with the upstream title (better than a slug re-case).
  // Before gameIds is derived -- everything downstream (covers, sizes,
  // statuses) treats them like any other game.
  const apiTitles = new Map();
  for (const [slug, added] of mergeApiGames(byGame, apiGames)) {
    byGame.set(slug, added.slugs);
    if (added.title) apiTitles.set(slug, added.title);
  }

  let covers = {};
  try { covers = JSON.parse(await readFile(THUMB_CACHE, 'utf8')); } catch {}
  const gameIds = [...byGame.keys()].sort();

  // The site's own sort data (featured-order + series groups) and the
  // discovery stamps. prevGames carries discoveredAt forward verbatim (a
  // rebuild never re-stamps an old game) and the sort fields back when the
  // homepage cache is unavailable, so an offline rebuild never regresses a
  // good featured order into a name order.
  let prevGames = [];
  try { prevGames = (JSON.parse(await readFile(OUT_PATH, 'utf8'))).games ?? []; } catch {}
  const prevById = new Map(prevGames.map((g) => [g.id, g]));
  let homeSort = { featuredByGameId: new Map(), seriesGroups: [] };
  try {
    homeSort = parseHomeSort(await cached(HOME_URL, HOME_CACHE, offline));
  } catch (err) {
    console.warn(`home sort data unavailable (${err.message}); keeping the previous catalog's sort fields`);
  }
  const homeFresh = homeSort.featuredByGameId.size > 0;
  const seriesOfId = seriesByGameId(homeSort.seriesGroups);
  const nowISO = new Date().toISOString();
  const discovered = nextDiscoveredAt(prevGames, gameIds, nowISO);

  if (!offline) {
    await pmap(gameIds, 12, async (gameId) => {
      if (covers[gameId]) return;
      covers[gameId] = await gameCover(gameId);
    });

    for (const gameId of gameIds) {
      if (covers[gameId]) continue;
      covers[gameId] = await pageCover(gameId);
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  // Offline: the cache is reused as-is -- no probing, no rewrite. A game with
  // no cached cover keeps a null thumbnail; SOURCES reports the cache age.

  const games = await Promise.all(gameIds.map(async (gameId) => {
    const cover = covers[gameId] ?? null;
    const prev = prevById.get(gameId);
    const apiGame = apiGames.get(gameId);
    // Featured rank + series come from the homepage (keyed by the API's game
    // id); when the homepage data is unavailable the previous values carry
    // forward so an offline rebuild cannot regress the stored order.
    const featuredOrder = homeFresh
      ? (apiGame?.id != null ? homeSort.featuredByGameId.get(apiGame.id) ?? null : null)
      : prev?.featuredOrder ?? null;
    const series = homeFresh
      ? (apiGame?.id != null ? seriesOfId.get(apiGame.id) ?? null : null)
      : prev?.series ?? null;
    const maps = await Promise.all([...byGame.get(gameId)].sort().map(async (slug) => {
      const key = `${gameId}/${slug}`;
      const dirs = {
        tiles: outPath('tiles', gameId, slug),
        data: outPath('data', gameId, slug),
        media: outPath('media', gameId, slug),
        viewer: outPath('viewer', 'maps', gameId, slug),
      };
      const ready = existsSync(path.join(dirs.viewer, 'overlay.json'));
      // Exact or nothing (BACKLOG section 4). Precedence: a complete CDN-census
      // entry is the canonical catalog size -- tiles + media + allowance, the
      // definition this feature ships, validated by kyoto's census matching the
      // on-disk tile bytes to the byte (18,725,971, gate run 2026-10-23). Ready
      // maps without an index entry keep the disk measurement as before
      // (hollow-knight/hallownest: 74,875,184, byte-identical across builds).
      // Nothing else shows a number, and no location-count estimate is ever
      // emitted.
      let bytes = null;
      let sizeSource = null;
      const census = catalogSize(sizeIndex[key]);
      if (census !== null) {
        bytes = census;
        sizeSource = 'census';
      } else if (ready) {
        bytes = 0;
        for (const d of Object.values(dirs)) bytes += await dirBytes(d);
        sizeSource = 'disk';
      }
      // BACKLOG 9: pin images are opt-in, so a ready map may or may not carry
      // its media. The media layout is flat (<id>.<ext> directly inside), so a
      // shallow readdir answers this; atomic writes guarantee entries are
      // non-empty at rest.
      let mediaState = null;
      if (ready) {
        try {
          mediaState = (await readdir(dirs.media)).length > 0 ? 'local' : 'absent';
        } catch {
          mediaState = 'absent';
        }
      }
      return {
        slug,
        title: MAPS[key]?.title || slug,
        thumbnail: cover,
        status: ready ? 'ready' : 'not-added',
        sizeBytes: bytes,
        sizeSource,
        mediaState,
        locations: locations.get(key) ?? null,
      };
    }));
    return {
      id: gameId,
      name: apiTitles.get(gameId) || gameName(gameId),
      thumbnail: cover,
      featuredOrder,
      releaseDate: apiGame?.releaseDate ?? prev?.releaseDate ?? null,
      series,
      discoveredAt: discovered.get(gameId),
      maps,
    };
  }));

  // The stored order IS the hub's default sort: featured-order ascending
  // (the site's Featured), unranked last, name as tie-break -- so every
  // consumer of catalog.json sees the site's order even without the hub.
  games.sort(featuredCompare);

  const out = { games, generatedAt: new Date().toISOString() };
  await writeFileAtomic(OUT_PATH, JSON.stringify(out, null, 2));
  // maps-index.json (the viewer's map switcher) is regenerated here from the
  // same data as the catalog. It had been an orphaned Phase-4 stub with a
  // single entry, which hid the switcher for every other game: the switcher
  // filters this list client-side per game and only shows when the game has
  // more than one map.
  // Downloaded maps only: a not-downloaded map has no tiles, so switching to
  // it would render void -- the switcher is a viewer of the local archive,
  // not of the upstream catalog.
  await writeFileAtomic(outPath('viewer', 'maps-index.json'), JSON.stringify({
    maps: games.flatMap((g) => g.maps
      .filter((m) => m.status === 'ready')
      .map((m) => ({ key: `${g.id}/${m.slug}`, game: g.id, slug: m.slug, title: m.title }))),
    defaultMap: 'hollow-knight/hallownest',
  }, null, 2));
  if (!offline) {
    await writeFileAtomic(THUMB_CACHE, JSON.stringify(covers, null, 2)).catch((e) =>
      console.warn(`WARNING: thumbnail cache write failed (${e.message}) -- the catalog above is unaffected, but the next covers run re-probes every game`));
  }
  if (offline) {
    // One machine-readable line before the summary; the hub's rebuild route
    // relays it as the `sources` ages in its response.
    console.log(`SOURCES sitemap=${await cacheAge(SITEMAP_CACHE)} maps-api=${await cacheAge(MAPS_API_CACHE)} thumbnails=${await cacheAge(THUMB_CACHE)}`);
  }
  console.log(`catalog: ${games.length} games, ${games.reduce((a, g) => a + g.maps.length, 0)} maps -> ${OUT_PATH}`);
  return out;
}

/**
 * BACKLOG 2b (--covers): re-probe every game's cover and rewrite
 * thumbnails-v2.json, then rebuild catalog.json from it. Sequential at the
 * spec's 150 ms between games -- 263 games of up to four GET probes each is a
 * minutes-long run -- so the cache is rewritten atomically after EVERY game:
 * a killed or cancelled run keeps exactly the entries probed so far (there
 * are no byte files to corrupt; the entries are the resolved urls), and the
 * server-side job can still rebuild the catalog from the partial cache. A
 * game whose four candidates all fail keeps its previous entry, or counts
 * toward `failed` when it had none -- the SUMMARY's kept/failed split. The
 * per-game COVERS line is the machine-readable progress the hub job parses
 * into /api/status; the SUMMARY line is its end signal. The final rebuild
 * reuses the --offline path in-process -- the same fetch kill the --offline
 * CLI arms, so a clean finish here is still a proof of zero requests while
 * catalog.json is written.
 */
export async function refreshCovers() {
  const gameIds = [...new Set((await sitemapMaps()).map((k) => k.slice(0, k.indexOf('/'))))].sort();
  let covers = {};
  try { covers = JSON.parse(await readFile(THUMB_CACHE, 'utf8')); } catch {}
  await mkdir(path.dirname(THUMB_CACHE), { recursive: true });

  const total = gameIds.length;
  console.log(`covers: re-probing ${total} games (sequential, 150 ms pacing)`);
  let probed = 0, refreshed = 0, kept = 0, failed = 0;
  for (let i = 0; i < total; i++) {
    const gameId = gameIds[i];
    const url = await gameCover(gameId);
    probed++;
    if (url) { covers[gameId] = url; refreshed++; }
    else if (covers[gameId]) kept++; // all candidates failed: the old entry stays
    else failed++;
    await writeFileAtomic(THUMB_CACHE, JSON.stringify(covers, null, 2));
    console.log(`COVERS probed=${probed} total=${total} refreshed=${refreshed} kept=${kept} failed=${failed}`);
    if (i < total - 1) await sleep(150);
  }
  console.log(`COVERS-SUMMARY probed=${probed} refreshed=${refreshed} kept=${kept} failed=${failed}`);

  globalThis.fetch = () => { throw new Error('offline: network disabled'); };
  await buildCatalog({ offline: true });
}

if (isMain) {
  // --offline kills fetch at import; --covers probes the network by design,
  // so the combination is refused instead of probing into the kill.
  if (OFFLINE && process.argv.includes('--covers')) {
    console.error('--offline and --covers are mutually exclusive');
    process.exit(1);
  }
  const run = process.argv.includes('--covers') ? refreshCovers : buildCatalog;
  run().catch((err) => { console.error(err.message); process.exit(1); });
}
