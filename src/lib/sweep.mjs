// The shared measurement core for CDN size censuses (BACKLOG section 4).
//
// WHY THIS EXISTS
// census-size.mjs grew the exact-or-nothing rules inline (the HEAD policy, the
// id resolver, the tiles/media censuses); the one-time sweep over the ~775
// unmirrored sitemap maps (measure-all.mjs, BACKLOG 4's remainder) needs every
// one of them plus machinery census-size never had: discovering a rect for a
// never-measured map without downloading it, and classifying refusals. Both
// CLIs import from here so the rules live once. The measured facts underneath:
import { outPath } from './paths.mjs';
// - HEAD Content-Length on tiles.mapgenie.io is byte-equal to the tile file
//   (verified 68/68 sampled tiles, 2026-10-23); a sustained ~34 HEAD/s at
//   concurrency 16 with zero errors.
// - 403/404 is S3 AccessDenied for a key that does not exist -- definitive
//   "absent", contributing 0 bytes, never retried (lib/http.mjs policy).
// - Every request carries an explicit timeout: Node fetch has no default one,
//   so a bare fetch can hang an unattended 1.5-day sweep forever.
//
// The sweep's economics (BACKLOG 4, measured 2026-10-24): ~775 maps x ~8-12 min
// is ~1.5 days at 4-way on a VPS and ~13 GB of traffic HEAD-first (~19k
// requests/map). Trimming each rect the way measure.mjs does -- md5 every
// zoomMax tile -- would instead cost ~14k body GETs (~45 MB) per map, ~40 GB
// over the sweep. discoverRect() therefore body-GETs ONE low zoom per set
// (<= TRIM_TILE_BUDGET tiles) and shifts the modal-md5 content bbox up; the
// containment argument is documented at shiftRectUp().
import { createHash } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './atomic.mjs';
import { CONCURRENCY, HEADERS, TILES_CDN } from './config.mjs';
import { fetchPageWithRetry, fetchWithRetry, headSize, pmap, progress, resilientFetch } from './http.mjs';
import { modalHashOf, touchesWorldEdge } from './rect.mjs';
import { DATA_ALLOWANCE, mediaUrlsOf } from './size.mjs';
import { MAPS, dataDir } from './maps.mjs';
import { lngLatToTile } from './overlay.mjs';
import { extractMapData } from './scrape.mjs';
import { zoomCandidates } from './zooms.mjs';
import { mapsApiList } from '../pipeline/build-catalog.mjs';

export const SWEEP_LOG_PATH = outPath('viewer', 'sweep-log.json');

// The body-GET budget for one set's low-zoom trim (see module header). 4096
// tiles is ~13 MB at the 1-3 KB tiles measure -- the cap that keeps the sweep's
// body traffic an order of magnitude under the HEAD traffic.
export const TRIM_TILE_BUDGET = 4096;
// measure.mjs's seed spiral cap (its ring walks stop at the same bound); the
// start coordinate normally lands on content, so 32 rings is already a generous
// off-map tolerance.
export const SEED_SPIRAL_CAP = 32;
// Backstop for the ring walk, NOT the practical bound: the per-map wall budget
// refuses a runaway walk first (a ring at d=128 alone is ~1000 HEADs). Walked
// rects observed live are 64x59..108x128, i.e. d<=64 territory; a map whose
// 403 boundary is >129 tiles from its seed needs a human, not a bigger cap.
export const RING_CAP = 128;
// The zoom ladder the fallback set-probe walks when a map's page is
// WAF-refused. Observed set ranges are z8..z15 (registry + measured pages); 6
// and 18 leave headroom on both sides at one HEAD per (set, order, zoom).
export const PROBE_ZOOM_MIN = 6;
export const PROBE_ZOOM_MAX = 18;

// A refusal is not a failure of the run: it is a map the exact-or-nothing rule
// refuses to guess a number for. measure-all records it in the sweep log and
// the next run retries (index skips only complete entries).
export class SweepRefusal extends Error {
  constructor(reason, detail) {
    super(detail || reason);
    this.reason = reason;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// pure rect helpers (seg-space: the two URL path segments after the zoom, in
// the set's own axis order -- all trimming math is per-coordinate, so it is
// identical whichever of {x}/{y} the CDN keys first)
// ---------------------------------------------------------------------------

export function bboxOf(cells) {
  const b = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  for (const [x, y] of cells) {
    if (x < b.minX) b.minX = x;
    if (x > b.maxX) b.maxX = x;
    if (y < b.minY) b.minY = y;
    if (y > b.maxY) b.maxY = y;
  }
  return b;
}

export function rectCells(rect) {
  const cells = [];
  for (let y = rect.minY; y <= rect.maxY; y++)
    for (let x = rect.minX; x <= rect.maxX; x++) cells.push([x, y]);
  return cells;
}

export function rectTiles(rect) {
  return (rect.maxX - rect.minX + 1) * (rect.maxY - rect.minY + 1);
}

export function rectContains(rect, x, y) {
  return x >= rect.minX && x <= rect.maxX && y >= rect.minY && y <= rect.maxY;
}

export function rectUnion(rects) {
  return {
    minX: Math.min(...rects.map((r) => r.minX)),
    maxX: Math.max(...rects.map((r) => r.maxX)),
    minY: Math.min(...rects.map((r) => r.minY)),
    maxY: Math.max(...rects.map((r) => r.maxY)),
  };
}

export function shiftRectDown(rect, levels) {
  return {
    minX: rect.minX >> levels,
    maxX: rect.maxX >> levels,
    minY: rect.minY >> levels,
    maxY: rect.maxY >> levels,
  };
}

/**
 * A zoom-z rect scaled back up to zoom z+levels, tile-aligned outward: the
 * image of [a..b] under the up-shift is [a<<s .. (b+1)<<s - 1].
 *
 * CONTAINMENT (the safety argument behind the sweep's whole trim strategy): a
 * content bbox measured at a low zoom, shifted up, CONTAINS the zoomMax
 * content bbox. Every zoomMax content tile's ancestor at the low zoom is a
 * present, non-modal tile -- downsampling mixes content into the parent image,
 * and the pyramid serves the parent of every served child (the same assumption
 * measure.mjs's zUsable census rests on) -- so it lies inside the low-zoom
 * content bbox, so the zoomMax tile lies inside the shifted rect. The shifted
 * rect is therefore a safe OUTER bound: looser than the true zoomMax content
 * bbox by at most 2^levels - 1 tiles per side (one tile at the typical
 * single-level descent), never a cut. For SIZING that is the right error
 * direction: a looser rect HEADs a few extra void tiles (real CDN bytes), a
 * cut rect would silently drop content from the total.
 */
export function shiftRectUp(rect, levels) {
  if (!levels) return { ...rect };
  return {
    minX: rect.minX << levels,
    maxX: ((rect.maxX + 1) << levels) - 1,
    minY: rect.minY << levels,
    maxY: ((rect.maxY + 1) << levels) - 1,
  };
}

/**
 * Human-facing shape of a rect's interior 403 holes, from the probe data the
 * interior sweep already collected. `column`/`row` name the measured 2026-11-16
 * failure mode (crimson-forest: every hole in one x-column, z14 solid beneath
 * -- a tile-generation seam in the CDN's top rung, not content shape);
 * `region` covers the genuine irregular-polygon case the refusal exists for.
 * Pure; no network.
 */
export function holePattern(cells) {
  const n = cells.length;
  if (!n) return { kind: 'none', count: 0, describe: 'no holes' };
  const xs = new Set(cells.map((c) => c.x));
  const ys = new Set(cells.map((c) => c.y));
  if (xs.size === 1) {
    const x = cells[0].x;
    return { kind: 'column', x, count: n, describe: `all ${n} holes share column x=${x} -- a missing column in the served pyramid, not content shape` };
  }
  if (ys.size === 1) {
    const y = cells[0].y;
    return { kind: 'row', y, count: n, describe: `all ${n} holes share row y=${y} -- a missing row in the served pyramid, not content shape` };
  }
  const b = bboxOf(cells.map((c) => [c.x, c.y]));
  return {
    kind: 'region',
    count: n,
    bbox: b,
    describe: `${n} holes spread across x${b.minX}..${b.maxX} y${b.minY}..${b.maxY}`,
  };
}

/**
 * The content bbox among one rect's tiles: present (non-null hash) and not the
 * modal (void) hash. Mirrors measure.mjs's content census -- a hash seen once
 * is not evidence of void padding, so a null modal trims nothing (modalHashOf
 * enforces the same >= 2 rule). Returns null when no tile is content.
 */
export function contentBBox(rect, hashAt) {
  const cells = rectCells(rect);
  const hashes = cells.map(([x, y]) => hashAt(x, y));
  const modal = modalHashOf(hashes);
  const content = cells.filter((_, i) => hashes[i] !== null && hashes[i] !== modal);
  return content.length ? bboxOf(content) : null;
}

// ---------------------------------------------------------------------------
// set names, normalization, the generalized plan
// ---------------------------------------------------------------------------

/**
 * The fallback probe list when a map's page is unreachable (WAF 701/403) and
 * window.mapData -- the authoritative tile-set source -- cannot be scraped.
 * Observed live set names are default-v1/v2/v3, titles-v1, clean-v1 (registry
 * plus every measured page); the ranges are padded (default to v9, titles/clean
 * to v4) so a version bump does not take the sweep down. Dead names cost two
 * ladder probes (yx+xy) each and are dropped; entries measured this way carry
 * setsProbed: true so a human can re-census them from the page later.
 *
 * `registry` defaults to MAPS so every caller probes the live registry. The
 * parameter exists for the sweep test: maps.generated.json is gitignored
 * machine state, so a fresh clone carries no page-specific set names to
 * assert -- the test injects a small fixture to pin the union itself
 * (registry names added, static names deduped, order stable).
 */
export function candidateSetNames(registry = MAPS) {
  const names = [];
  for (let v = 1; v <= 9; v++) names.push(`default-v${v}`);
  for (let v = 1; v <= 4; v++) names.push(`titles-v${v}`);
  for (let v = 1; v <= 4; v++) names.push(`clean-v${v}`);
  // Hub-added maps declare page-specific named sets (observed:
  // phase-one-v2, purified-v2) outside the versioned families. The probe
  // list unions every set name the REGISTRY has seen, so a newly added map
  // is always probeable without editing this function -- the registry is
  // the bounded source of truth, and the sweep test pins that union
  // through the registry parameter.
  for (const m of Object.values(registry)) {
    for (const s of m.tileSets ?? []) {
      if (!names.includes(s)) names.push(s);
    }
  }
  return names;
}

/**
 * Registry/ad-hoc maps carry tileSets as name strings and one zoomMin/zoomMax
 * for every set (the lib/maps.mjs model). The sweep works per set -- each set
 * has its own axis order and zoom range -- so normalize to
 * { name, order, minZoom, maxZoom } objects. The registry's map-level `axis`
 * (measured from the page template; 'yx' implicit when absent) drives `order`,
 * so a registry map and its census always address the same key space.
 */
export function normalizeRegistryMap(map) {
  const order = map.axis === 'xy' ? 'xy' : 'yx';
  return {
    ...map,
    tileSets: map.tileSets.map((s) =>
      typeof s === 'string'
        ? { name: s, order, minZoom: map.zoomMin, maxZoom: map.zoomMax }
        : { order, minZoom: map.zoomMin, maxZoom: map.zoomMax, ...s }
    ),
  };
}

/**
 * The generalized buildPlan (lib/tiles.mjs): every tile of the map's rect for
 * every set over that set's own zoom range, with the set's own axis order.
 * For a normalized registry map (order 'yx', map zooms) the output is
 * byte-identical to buildPlan -- same job objects in the same order -- which
 * is what lets census-size.mjs share this without changing behavior
 * (pinned by test/sweep.test.mjs).
 *
 * Axis order is per map and must come from the site's own URL template, never
 * be assumed: caribbean-sea's pattern is {z}/{x}/{y} while every onimusha map
 * is {z}/{y}/{x} (measured pages, 2026-10-24). For SIZING the choice cannot
 * change the byte total (the walk and the census both address the same seg-space
 * key set either way), but it is recorded per set in the index entry because a
 * registry entry built later must use the right one.
 */
export function planJobs(map) {
  const jobs = [];
  for (const set of map.tileSets) {
    const zMin = set.minZoom ?? map.zoomMin;
    const zMax = set.maxZoom ?? map.zoomMax;
    const tilePath = set.tilePath ?? map.tilePath;
    for (let z = zMin; z <= zMax; z++) {
      const r = shiftRectDown(map.rect, map.zoomMax - z);
      for (let y = r.minY; y <= r.maxY; y++) {
        for (let x = r.minX; x <= r.maxX; x++) {
          const [a, b] = set.order === 'xy' ? [x, y] : [y, x];
          jobs.push({ set: set.name, z, x, y, remote: `${tilePath}/${set.name}/${z}/${a}/${b}.jpg` });
        }
      }
    }
  }
  return jobs;
}

// ---------------------------------------------------------------------------
// the shared census pieces (promoted from census-size.mjs)
// ---------------------------------------------------------------------------

// One HEAD under the census rules, via headSize in lib/http.mjs so the
// timeout/retry/absent-classification policy lives in ONE place (and is unit-
// tested offline with an injected fetch). 30s per attempt: the CDNs answer in
// well under a second at ~34 HEAD/s (measured 2026-10-23); 30s only ever
// elapses on a dead connection, which is exactly what must not hang the run.
export function headCensus(url) {
  return headSize(url, { headers: HEADERS, timeoutMs: 30_000 });
}

/**
 * HEAD every planned tile and sum Content-Length. Byte-compatible with the
 * census-size.mjs inline original (same stats, same progress cadence) plus a
 * `guard` hook measure-all uses to enforce its per-map wall budget -- pmap
 * traps a per-item throw into {__error}, so the guard's throw is re-raised
 * after the batch.
 */
export async function censusTiles(map, { concurrency = CONCURRENCY, onProgress = progress, guard = null } = {}) {
  const jobs = planJobs(map);
  const stats = { total: jobs.length, tilesBytes: 0, absentTiles: 0, errors: 0 };
  if (jobs.length === 0) return stats;
  const t0 = Date.now();
  let done = 0;
  const results = await pmap(jobs, concurrency, async (job) => {
    if (guard) guard();
    const r = await headCensus(`${TILES_CDN}${job.remote}`);
    if (r.kind === 'size') stats.tilesBytes += r.bytes;
    else if (r.kind === 'absent') stats.absentTiles++;
    else stats.errors++;
    done++;
    if (done % 25 === 0 || done === jobs.length) onProgress('tiles', done, jobs.length, t0);
  });
  // headCensus classifies every failure and never throws, so a trapped error
  // here can only be the guard's -- re-raise it instead of letting a budget
  // abort masquerade as a finished census.
  const trapped = results.find((r) => r && r.__error);
  if (trapped) throw trapped.__error;
  return stats;
}

const MAP_DETAIL_API = (id) => `https://mapgenie.io/api/v1/maps/${id}`;
const DATA_API = (id) => `https://mapgenie.io/api/v1/maps/${id}/data`;

// The maps API list nests `game` as a JSON string in some entries (observed in
// out/.cache/maps-api.json); parse it the way build-catalog.mjs does.
export function parseGameField(m) {
  let game = m.game;
  if (typeof game === 'string') { try { game = JSON.parse(game); } catch { game = null; } }
  return game;
}

export function findMapsEntry(list, game, slug) {
  return list.find((m) => parseGameField(m)?.slug === game && m.slug === slug) ?? null;
}

// Registry entries carry id; ad-hoc/sweep maps may not, so resolve it from the
// maps API (same source build-catalog.mjs uses, same 6h cache).
export async function resolveMapId(map, list = null) {
  if (map.id) return map.id;
  try {
    const l = list ?? JSON.parse(await mapsApiList());
    return findMapsEntry(l, map.game, map.slug)?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * The per-map detail endpoint -- verified live 2026-10-24 to answer 200 for
 plain Node fetches with browser headers and to carry initial_latitude /
 * initial_longitude. Those two fields are byte-equal to the page's
 * mapConfig.start_lng/start_lat (the start coordinate measure.mjs seeds its
 * ring expansion from), which is what lets the sweep seed a walk without the
 * page. The endpoint does NOT carry tile_sets -- those stay page-scrape or
 * probe territory.
 */
export async function mapDetail(id) {
  const r = await fetchPageWithRetry(MAP_DETAIL_API(id));
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** The seed the detail endpoint carries, or null when it lacks usable coords. */
export function seedOfDetail(detail) {
  const lat = detail?.initial_latitude;
  const lng = detail?.initial_longitude;
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lng, lat } : null;
}

/**
 * Media census, byte-compatible with the census-size.mjs inline original
 * (same fallback chain, same console lines): /data API, then the map's own
 * saved payload, then mediaBytes: null / complete: false -- never a guessed
 * media total. `guard` is the same wall-budget hook as censusTiles.
 */
export async function censusMedia(map, { mediaFile = null, concurrency = CONCURRENCY, onProgress = progress, guard = null } = {}) {
  const out = { mediaBytes: null, mediaCount: 0, mediaComplete: false };
  let data = null;
  if (mediaFile) {
    data = JSON.parse(await readFile(mediaFile, 'utf8'));
  } else {
    const id = await resolveMapId(map);
    let apiStatus = 'no map id';
    if (id) {
      try {
        const r = await fetchWithRetry(DATA_API(id));
        apiStatus = `HTTP ${r.status}`;
        if (r.status === 200) data = await r.json();
      } catch (err) {
        apiStatus = err.message;
      }
    }
    if (!data) {
      // The main site's WAF refuses Node (HTTP 701 for fetch-data.mjs, 403 in
      // both gate runs of 2026-10-23) -- but a mirrored map already carries the
      // exact payload the API would return: fetch-data.mjs writes the API
      // response verbatim to out/data/<game>/<slug>/map-data.json. Using it is
      // not a guess -- it is the same artifact a browser-captured --media-file
      // points at -- so prefer it over writing a knowingly incomplete entry.
      const localFile = `${dataDir(map)}/map-data.json`;
      try {
        data = JSON.parse(await readFile(localFile, 'utf8'));
        console.log(`media: data API unusable (${apiStatus}) -- using the map's own saved payload ${localFile}`);
      } catch {
        console.log(`media: data API returned ${apiStatus} and no saved payload exists at ${localFile}`);
        console.log(`media: a browser-captured fallback exists -- save ${id ? DATA_API(id) : 'the /data URL'} from a real browser and re-run with --media-file <saved.json> (same pattern as fetch-data.mjs --api)`);
        return out;
      }
    }
  }

  // A payload without an array `locations` (a 200-but-wrong-shape API body, or
  // a --media-file saved for the wrong map) must not read as "zero media" --
  // that would present a tiles-only total as exact. Unusable payload = same
  // treatment as no payload: mediaBytes null, complete false, never a guess.
  const urls = mediaUrlsOf(data);
  if (urls === null) {
    console.log(`media: payload has no usable locations array -- wrong map or wrong shape; writing mediaBytes: null, complete: false (never a tiles-only total)`);
    console.log(`media: re-capture the /data payload for THIS map from a real browser and re-run with --media-file <saved.json> (same pattern as fetch-data.mjs --api)`);
    return out;
  }
  out.mediaCount = urls.length;
  const t0 = Date.now();
  let done = 0;
  let errors = 0;
  const results = await pmap(urls, concurrency, async (url) => {
    if (guard) guard();
    const r = await headCensus(url);
    if (r.kind === 'size') out.mediaBytes += r.bytes;
    else if (r.kind === 'error') errors++;
    // absent: 0 bytes, definitive, does not break completeness
    done++;
    if (done % 25 === 0 || done === urls.length) onProgress('media', done, urls.length, t0);
  });
  const trapped = results.find((r) => r && r.__error);
  if (trapped) throw trapped.__error;
  if (out.mediaBytes === null) out.mediaBytes = 0;
  // Errors here mean the media total undercounts, which is exactly the wrong
  // number the exact-or-nothing rule exists to prevent.
  out.mediaComplete = errors === 0;
  if (errors > 0) console.log(`media: ${errors} URLs failed after retries; entry marked incomplete`);
  return out;
}

// ---------------------------------------------------------------------------
// tile-set resolution: the page (primary) or the candidate probe (fallback)
// ---------------------------------------------------------------------------

/**
 * One tile_sets[] entry of window.mapData -> { name, order, tilePath }.
 * The pattern is the site's own URL template,
 * e.g. hollow-knight/hallownest/titles-v1/{z}/{y}/{x}.jpg (or {z}/{x}/{y} --
 * caribbean-sea). The set name is the segment before the first {token}
 * segment (measure.mjs's setName rule); the axis order is which of {x}/{y}
 * comes first; the tilePath is the CDN key prefix before the set name.
 * Returns null when the pattern lacks the {x}/{y} tokens -- URLs cannot be
 * built from it and the map must be refused, not guessed.
 */
export function setFromPattern(pattern) {
  const parts = pattern.split('/');
  const ti = parts.findIndex((p) => p.includes('{'));
  if (ti < 2) return null;
  const xi = parts.findIndex((p) => p.includes('{x}'));
  const yi = parts.findIndex((p) => p.includes('{y}'));
  if (xi < 0 || yi < 0) return null;
  return {
    name: parts[ti - 1],
    order: xi < yi ? 'xy' : 'yx',
    tilePath: parts.slice(0, ti - 1).join('/'),
  };
}

/**
 * Scrape a map page's window.mapData into sweep-shaped sets + the page's own
 * start coordinate. PRIMARY source: tile_sets[].pattern is authoritative for
 * names, axis order and per-set zoom ranges. Returns null on any failure --
 * WAF 701/403, a parse error, or sets without usable patterns/zooms -- so the
 * caller falls back to candidateSetNames() probing.
 */
export async function pageTileSets(game, slug) {
  try {
    const r = await fetchPageWithRetry(`https://mapgenie.io/${game}/maps/${slug}`);
    if (r.status !== 200) return null;
    const md = extractMapData(await r.text());
    const cfg = md.mapConfig ?? {};
    const rawSets = cfg.tile_sets ?? [];
    if (!rawSets.length) return null;
    const sets = [];
    for (const s of rawSets) {
      const base = s?.pattern ? setFromPattern(s.pattern) : null;
      // The page's zoom fields are UI declarations, not served facts --
      // observed 2026-11-05: a page declaring max_zoom 15 over a pyramid that
      // tops out at tiles_max_zoom 14 (every z15 tile 403s). zoomCandidates
      // turns the declarations into a hint-priority candidate range
      // (tiles_max_zoom, then the largest bounds key, then max_zoom; bottom =
      // min_zoom vs the smallest bounds key). walkSet's probes verify the
      // hint: a walk at an unserved top finds nothing and the map is refused
      // for a human, never guessed. An inverted or empty candidate range
      // would plan 0 tiles inside a complete:true entry -- an undercount the
      // exact-or-nothing rule exists to prevent -- so it refuses here.
      const cand = zoomCandidates(s);
      if (!base || !cand.top.length || cand.bottom === null || cand.bottom > cand.top[0]) return null;
      sets.push({ ...base, minZoom: cand.bottom, maxZoom: cand.top[0] });
    }
    const start = Number.isFinite(cfg.start_lng) && Number.isFinite(cfg.start_lat)
      ? { lng: cfg.start_lng, lat: cfg.start_lat }
      : null;
    return { sets, start, id: md.map?.id ?? null };
  } catch {
    return null;
  }
}

/**
 * The fallback: discover which candidate sets exist at the seed tile when the
 * page is unreachable. For every candidate name, HEAD the seed-point tile at
 * every zoom of the ladder in BOTH axis orders.
 *
 * - A name lives iff some zoom answers 200 in some order; its zoom range is
 *   the span of hits in the winning order (the seed point sits on the map, and
 *   the CDN serves the void tile too, so the containing tile is served at
 *   every zoom the set serves; a start coordinate off the served extent ends
 *   as a no-seed refusal in discoverRect, never as a wrong number).
 * - The order that reaches the HIGHEST hit zoom is the CDN's keying. The wrong
 *   order can still hit at low zooms, where the x and y ranges collapse into
 *   the same few tiles and the transposed URL happens to exist -- but it can
 *   never outhigh the right one, so max-hit-zoom breaks the tie correctly. On
 *   an exact tie either order yields the same byte total (the walk addresses
 *   the same seg-space key set), so 'yx' (the registry default) wins.
 * - Bounded by construction: 17 names x 2 orders x 13 zooms = 442 HEADs worst
 *   case, ~22s at the measured conc-8 rate.
 */
export async function probeTileSets({ tilePath, seed, concurrency = 8, deadlineAt = null }) {
  const ladder = [];
  for (let z = PROBE_ZOOM_MIN; z <= PROBE_ZOOM_MAX; z++) ladder.push(z);
  const probes = [];
  for (const name of candidateSetNames()) {
    for (const order of ['yx', 'xy']) {
      for (const z of ladder) {
        const p = lngLatToTile(seed.lng, seed.lat, z);
        const x0 = Math.floor(p.x), y0 = Math.floor(p.y);
        const [a, b] = order === 'xy' ? [x0, y0] : [y0, x0];
        probes.push({ name, order, z, url: `${TILES_CDN}${tilePath}/${name}/${z}/${a}/${b}.jpg` });
      }
    }
  }
  const flags = await pmap(probes, concurrency, async (p) => {
    if (deadlineAt && Date.now() > deadlineAt) {
      throw new SweepRefusal('budget-exceeded', 'wall budget exceeded while probing candidate tile sets');
    }
    return (await headCensus(p.url)).kind === 'size';
  });
  const trapped = flags.find((r) => r && r.__error);
  if (trapped) throw trapped.__error;

  const spans = new Map(); // name -> { yx: [zooms], xy: [zooms] }
  probes.forEach((p, i) => {
    if (!flags[i]) return;
    const byName = spans.get(p.name) ?? { yx: [], xy: [] };
    byName[p.order].push(p.z);
    spans.set(p.name, byName);
  });
  const found = [];
  for (const name of candidateSetNames()) {
    const byOrder = spans.get(name);
    if (!byOrder) continue;
    const yxMax = byOrder.yx.length ? Math.max(...byOrder.yx) : -1;
    const xyMax = byOrder.xy.length ? Math.max(...byOrder.xy) : -1;
    if (yxMax < 0 && xyMax < 0) continue;
    const order = xyMax > yxMax ? 'xy' : 'yx';
    const hits = byOrder[order];
    found.push({ name, order, tilePath, minZoom: Math.min(...hits), maxZoom: Math.max(...hits) });
  }
  return found;
}

// ---------------------------------------------------------------------------
// discoverRect: the never-measured map's extent, HEAD-first
// ---------------------------------------------------------------------------

/**
 * The plan's refusal classification as a pure decision (unit-tested offline;
 * discoverRect applies the same three rules):
 * - no seed hit in any set/zoom -> 'no-seed' (nothing to walk from);
 * - >1% HEAD errors among probed tiles -> 'head-errors' (the boundary or the
 *   bytes are unknowable; honest refusal beats a wrong number -- same >1%
 *   rule census-size.mjs applies to its plan);
 * - a rect touching the world edge -> 'world-edge' (the ring walk hit the
 *   grid end, not a 403 boundary, so it may have void-walked -- observed:
 *   caribbean-sea walked to 16383, the last tile of the z14 world).
 */
export function refusalReason({ seedHits = true, probed = 0, errors = 0, rect = null, zoomMax = 0 }) {
  if (!seedHits) return 'no-seed';
  if (errors > probed * 0.01) return 'head-errors';
  if (rect && touchesWorldEdge(rect, zoomMax)) return 'world-edge';
  return null;
}

// Complete shell at Chebyshev distance d from a box (interior excluded) -- the
// same generator measure.mjs's ring expansion uses.
function ringCells(box, d) {
  const cells = [];
  for (let a = box.minX - d; a <= box.maxX + d; a++) cells.push([a, box.minY - d], [a, box.maxY + d]);
  for (let b = box.minY - d + 1; b <= box.maxY + d - 1; b++) cells.push([box.minX - d, b], [box.maxX + d, b]);
  return cells;
}

function guardNow(ctx) {
  if (ctx.deadlineAt && Date.now() > ctx.deadlineAt) {
    throw new SweepRefusal('budget-exceeded', `wall budget exceeded after ${ctx.probed} HEADs`);
  }
  // The mid-walk form of the >1% rule: only once enough HEADs have landed that
  // 1% is more than a single blip (the final check in refusalReason has no
  // floor and stays exact).
  if (ctx.probed >= 100 && ctx.errors > ctx.probed * 0.01) {
    throw new SweepRefusal('head-errors', `${ctx.errors}/${ctx.probed} HEADs errored (>1%) mid-walk`);
  }
}

// One set's walk + trim. All coordinates are seg-space (the two URL segments
// in the set's axis order); per-coordinate math makes the axis order
// irrelevant to correctness, which is why a probed (guessed) order still
// yields exact bytes.
async function walkSet(ctx, set, seeds) {
  const tilePath = set.tilePath ?? ctx.tilePath;
  const url = (z, a, b) => `${TILES_CDN}${tilePath}/${set.name}/${z}/${a}/${b}.jpg`;
  const seen = new Set();
  const probe = async (cells) => {
    const fresh = cells.filter(([a, b]) => !seen.has(`${a},${b}`));
    fresh.forEach(([a, b]) => seen.add(`${a},${b}`));
    if (!fresh.length) return [];
    const flags = await pmap(fresh, ctx.concurrency, async ([a, b]) => {
      // Per item, not per batch: a ring shell at RING_CAP is ~1000 HEADs, and
      // a degraded CDN that burns the 30s timeout on each attempt (~97s at 3
      // retries) would push one batch hours past the wall budget before a
      // post-batch guard ever ran.
      guardNow(ctx);
      ctx.probed++;
      const r = await headCensus(url(set.maxZoom, a, b));
      if (r.kind === 'error') ctx.errors++;
      return r.kind === 'size';
    });
    // guardNow's throw is trapped by pmap into {__error}; without this check
    // the truthy {__error} object would count as a hit in the filter below.
    const trapped = flags.find((f) => f && f.__error);
    if (trapped) throw trapped.__error;
    return fresh.filter((_, i) => flags[i]);
  };

  // Seed: the start coordinate's tile at the set's max zoom, spiralling up to
  // SEED_SPIRAL_CAP rings (measure.mjs parity -- the start normally lands on
  // content; the spiral absorbs a start parked just off it). Seeds are tried
  // in order (API detail first, the page's own coords second); cells probed
  // for an earlier seed are known-absent and never re-HEADed.
  let seedHits = null;
  for (const seed of seeds) {
    const t = lngLatToTile(seed.lng, seed.lat, set.maxZoom);
    const x0 = Math.floor(t.x), y0 = Math.floor(t.y);
    const [a0, b0] = set.order === 'xy' ? [x0, y0] : [y0, x0];
    let hits = await probe([[a0, b0]]);
    if (!hits.length) {
      const sq = { minX: a0, maxX: a0, minY: b0, maxY: b0 };
      for (let d = 1; d <= SEED_SPIRAL_CAP && !hits.length; d++) hits = await probe(ringCells(sq, d));
    }
    if (hits.length) { seedHits = hits; break; }
  }
  if (!seedHits) {
    throw new SweepRefusal('no-seed', `${set.name}: no tile within ${SEED_SPIRAL_CAP} rings of any seed at z${set.maxZoom}`);
  }

  // Ring expansion, concentric on the seed's bounding square (a fixed
  // reference, so every tile inside the final rect is probed exactly once) --
  // measure.mjs's algorithm, HEAD-only. Holes inside the walked rect are NOT
  // refused here: for sizing an absent tile is simply 0 bytes, and the census
  // over the final plan counts them (measure.mjs refuses holes because the
  // registry must be a solid rectangle; the size index has no such constraint).
  const box = bboxOf(seedHits);
  const hits = [...seedHits];
  for (let d = 1; d <= RING_CAP; d++) {
    const found = await probe(ringCells(box, d));
    hits.push(...found);
    if (!found.length) break;
    if (d === RING_CAP) {
      throw new SweepRefusal('ring-cap', `${set.name}: rings still finding tiles at d=${RING_CAP} -- the 403 boundary is beyond the cap`);
    }
  }
  const walked = bboxOf(hits);

  // The trim: descend from the set's max zoom just until the rect fits
  // TRIM_TILE_BUDGET tiles, body-GET that one zoom, and shift the modal-md5
  // content bbox back up (shiftRectUp documents the containment argument).
  // Descending further would only loosen the rect (up to 2^shift - 1 tiles
  // per side); stopping at maxZoom when it already fits is the exact trim.
  let zt = set.maxZoom;
  while (zt > set.minZoom && rectTiles(shiftRectDown(walked, set.maxZoom - zt)) > TRIM_TILE_BUDGET) zt--;
  const shift = set.maxZoom - zt;
  const lowRect = shiftRectDown(walked, shift);
  if (rectTiles(lowRect) > TRIM_TILE_BUDGET) {
    throw new SweepRefusal('trim-budget', `${set.name}: even at its lowest zoom z${set.minZoom} the walked rect is ${rectTiles(lowRect)} tiles > ${TRIM_TILE_BUDGET}`);
  }
  const cells = rectCells(lowRect);
  let getErrors = 0;
  const hashes = await pmap(cells, ctx.concurrency, async ([a, b]) => {
    // Guarded per item for the same reason as the probe batches (up to
    // TRIM_TILE_BUDGET GETs in one pmap), and OUTSIDE the try: the catch
    // below counts GET errors toward the 1% refusal rule, and a budget abort
    // must surface as budget-exceeded, not masquerade as a dead tile.
    guardNow(ctx);
    try {
      const res = await resilientFetch(url(zt, a, b), { headers: HEADERS, timeoutMs: 30_000 });
      if (res.status === 403 || res.status === 404) return null; // absent, definitive
      if (res.status !== 200) { getErrors++; return null; }
      return createHash('md5').update(Buffer.from(await res.arrayBuffer())).digest('hex');
    } catch {
      getErrors++;
      return null;
    }
  });
  const trapped = hashes.find((h) => h && h.__error);
  if (trapped) throw trapped.__error;
  // An errored GET is an unknown tile: it can hide content at the bbox edge,
  // so beyond 1% of the trim census the rect is not trustworthy -- refuse
  // rather than risk a cut (same threshold as the HEAD rule).
  if (getErrors > cells.length * 0.01) {
    throw new SweepRefusal('trim-errors', `${set.name}: ${getErrors}/${cells.length} trim GETs failed after retries (>1%)`);
  }
  const hmap = new Map(cells.map(([a, b], i) => [`${a},${b}`, hashes[i]]));
  const lowContent = contentBBox(lowRect, (a, b) => hmap.get(`${a},${b}`));
  if (!lowContent) {
    // Every tile of the walked rect is the void tile at the trim zoom: the
    // set has no content signal to trim to. Keep its walked rect (present
    // tiles, real bytes -- an overestimate, never a cut) and let the caller
    // refuse the map if NO set shows content.
    return { set, rect: walked, walked, trim: null, noContent: true };
  }
  const trimmed = shiftRectUp(lowContent, shift);
  return { set, rect: trimmed, walked, trim: { zoom: zt, shift, from: walked, to: trimmed }, noContent: false };
}

/**
 * Discover a never-measured map's rect without downloading it.
 *
 * @param {object} args
 *   tilePath  CDN key prefix `<game>/<slug>` (fallback when a set has none)
 *   sets      [{ name, order, minZoom, maxZoom, tilePath? }] -- from the page
 *             (pageTileSets) or the candidate probe (probeTileSets)
 *   seeds     [{ lng, lat }, ...] -- tried in order (API detail first, the
 *             page's own start coords second)
 * @param {object} opts  concurrency (default 8, measure-all's per-worker
 *   share of the 32-in-flight budget), deadlineAt (wall-budget epoch ms),
 *   onInfo (milestone logger)
 * @returns {Promise<object>} the map's rect at the map zoomMax plus per-set
 *   facts, or { refused, detail }. Refusal reasons: no-sets, no-seed,
 *   ring-cap, trim-budget, trim-errors, head-errors, world-edge, no-content,
 *   budget-exceeded. The map rect is the UNION of the per-set trimmed rects:
 *   a set's content can lie outside another set's trim (measure.mjs observed
 *   clean-v1's void margin extending past titles-v1's), so an intersection
 *   could silently drop a set's tiles from the total; the union only ever
 *   adds absent (0-byte) tiles. Interior holes are counted, never refused.
 */
export async function discoverRect({ tilePath, sets, seeds }, { concurrency = 8, deadlineAt = null, onInfo = () => {} } = {}) {
  if (!sets?.length) return { refused: 'no-sets', detail: 'no tile sets resolved (page and probe both empty)' };
  if (!seeds?.length) return { refused: 'no-seed', detail: 'no start coordinate: map detail and page both lacked one' };
  const ctx = { tilePath, concurrency, deadlineAt, probed: 0, errors: 0 };
  try {
    const perSet = [];
    for (const set of sets) {
      onInfo(`${set.name}: walking z${set.minZoom}..${set.maxZoom} (${set.order}) from the seed`);
      const r = await walkSet(ctx, set, seeds);
      onInfo(`${set.name}: walked x${r.walked.minX}..${r.walked.maxX} y${r.walked.minY}..${r.walked.maxY}` +
        (r.trim ? ` -> trimmed @z${r.trim.zoom} to x${r.rect.minX}..${r.rect.maxX} y${r.rect.minY}..${r.rect.maxY}` : ' -> no content signal, keeping the walked rect'));
      perSet.push(r);
    }
    if (perSet.every((r) => r.noContent)) {
      return { refused: 'no-content', detail: 'every set\'s rect is uniformly void at its trim zoom -- no content to size' };
    }
    const zoomMax = Math.max(...sets.map((s) => s.maxZoom));
    const zoomMin = Math.min(...sets.map((s) => s.minZoom));
    const rect = rectUnion(perSet.map((r) => shiftRectUp(r.rect, zoomMax - r.set.maxZoom)));
    const reason = refusalReason({ seedHits: true, probed: ctx.probed, errors: ctx.errors, rect, zoomMax });
    if (reason === 'head-errors') {
      return { refused: reason, detail: `${ctx.errors}/${ctx.probed} HEADs errored (>1%)` };
    }
    if (reason === 'world-edge') {
      return {
        refused: reason,
        detail: `rect x${rect.minX}..${rect.maxX} y${rect.minY}..${rect.maxY} touches the world edge at z${zoomMax} -- the walk had no 403 boundary`,
      };
    }
    return {
      rect,
      zoomMin,
      zoomMax,
      sets: perSet.map((r) => r.set),
      trims: perSet.map((r) => ({ name: r.set.name, ...r.trim })),
      heads: { probed: ctx.probed, errors: ctx.errors },
    };
  } catch (err) {
    if (err instanceof SweepRefusal) return { refused: err.reason, detail: err.detail ?? err.message };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// index entry, skip decision, sweep log
// ---------------------------------------------------------------------------

/**
 * Assemble the size-index entry: the exact census-size.mjs shape plus two
 * informational fields -- setsProbed (true when the set names came from the
 * candidate probe because the page was unreachable; a page-scraped re-census
 * can tighten such an entry) and axisOrder per set (the URL template's
 * {x}/{y} order, needed if a registry entry is ever built from this walk).
 */
export function sweepEntry({ tiles, media, setsProbed, axisOrder }) {
  return {
    tilesBytes: tiles.tilesBytes,
    tileCount: tiles.total,
    absentTiles: tiles.absentTiles,
    mediaBytes: media.mediaBytes,
    mediaCount: media.mediaCount,
    dataAllowance: DATA_ALLOWANCE,
    totalBytes: tiles.tilesBytes + (media.mediaBytes ?? 0) + DATA_ALLOWANCE,
    complete: media.mediaComplete && media.mediaBytes !== null,
    countedAt: new Date().toISOString(),
    setsProbed: setsProbed === true,
    axisOrder,
  };
}

/**
 * The skip/force decision (pure; unit-tested offline). Registry maps are
 * ALWAYS skipped -- census-size.mjs owns them (their rect is a human-verified
 * registry fact, not a walk result), and --force re-censuses index entries,
 * not the registry. An incomplete index entry (media unknown) is re-run: only
 * complete:true entries are done.
 */
export function shouldSkip(key, { index = {}, registry = {}, force = false } = {}) {
  if (registry[key]) return { skip: true, reason: 'registered' };
  if (!force && index[key]?.complete) return { skip: true, reason: 'indexed' };
  return { skip: false };
}

/**
 * The sweep log: one { key, reason, at } record per refusal, appended across
 * runs. A refusal must retry next run (it never enters the size index), so
 * the log is the durable record of what still needs a human or a retry; a
 * completed index entry for the same key makes older log records ignorable
 * (refusalsInForce applies that rule). Missing file reads as an empty log;
 * anything else fails loudly, same corruption stance as loadIndex.
 */
export async function loadSweepLog(file = SWEEP_LOG_PATH) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error(`sweep log at ${file} is not an array`);
    return parsed;
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// Atomic whole-file write (lib/atomic.mjs): a sweep killed mid-write must
// not leave truncated JSON at the log's path.
export async function appendSweepLog(entries, file = SWEEP_LOG_PATH) {
  const log = await loadSweepLog(file);
  const all = log.concat(entries);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(all, null, 2));
  return all;
}

/**
 * Log records that still stand: those whose key has no complete index entry
 * newer than the record. An entry completed after a refusal supersedes it;
 * an incomplete entry (media unknown) does not -- the map still needs a
 * re-census, so its refusal history stays in force.
 */
export function refusalsInForce(log, index = {}) {
  return log.filter((e) => {
    const idx = index[e.key];
    if (!idx?.complete) return true;
    return !(e.at && idx.countedAt && idx.countedAt > e.at);
  });
}
