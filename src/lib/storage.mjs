// Storage accounting for the hub's drawer (BACKLOG 8): exact bytes on disk
// per downloaded map, split into the three categories the archive actually
// has (tiles / media / data), plus the totals and the largest map the UI
// scales its bars against. Pure module: fs reads only, no network — the
// route that serves it runs on local disk and the drawer makes no further
// calls after the page load.
//
// dirBytes used to live in build-catalog.mjs; it moved here so the server
// and the pipeline share one implementation instead of two walkers that
// could drift.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/** Recursive byte total of a directory; a missing or unreadable dir is 0. */
export async function dirBytes(dir) {
  let total = 0;
  try {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) total += await dirBytes(p);
      else total += (await stat(p)).size;
    }
  } catch {}
  return total;
}

/** The three on-disk categories of one map, under the archive root (out/). */
export function mapStoragePaths(game, slug, root) {
  return {
    tiles: path.join(root, 'tiles', game, slug),
    media: path.join(root, 'media', game, slug),
    data: path.join(root, 'data', game, slug),
  };
}

/**
 * Measure every given map. `maps` is [{ key, game, slug }] (the catalog's
 * ready rows). Returns maps sorted by total descending — the drawer renders
 * top-down and scales bars against `largest` — plus per-category totals.
 * When optimize-images.mjs left a record for the map (out/.state/optimize/,
 * the same '__' key flattening as the verify records), the row also carries
 * mediaSavedBytes + convertedAt; a missing or unreadable record attaches
 * nothing, so maps without one render exactly as before.
 */
export async function storageFor(maps, root) {
  const out = [];
  const totals = { tiles: 0, media: 0, data: 0, all: 0 };
  for (const m of maps) {
    const paths = mapStoragePaths(m.game, m.slug, root);
    const tiles = await dirBytes(paths.tiles);
    const media = await dirBytes(paths.media);
    const data = await dirBytes(paths.data);
    const total = tiles + media + data;
    const row = { key: m.key, game: m.game, slug: m.slug, tiles, media, data, total };
    try {
      const rec = JSON.parse(await readFile(path.join(root, '.state', 'optimize', `${m.game}__${m.slug}.json`), 'utf8'));
      row.mediaSavedBytes = rec.savedBytes;
      row.convertedAt = rec.at;
    } catch {}
    out.push(row);
    totals.tiles += tiles;
    totals.media += media;
    totals.data += data;
    totals.all += total;
  }
  out.sort((a, b) => b.total - a.total);
  const largest = out.length ? out[0].total : 0;
  return { maps: out, largest, totals };
}

/**
 * TTL cache over storageFor. Measured 2026-11-16: /api/storage walks the
 * whole archive per call -- 11-13.6 s on the real tree -- and the hub page
 * calls it on EVERY load. The cache keys on the ready-map list (an add or
 * remove changes the key and recomputes) and expires after `ttlMs`; the
 * server additionally invalidates when a map operation finishes, so a fresh
 * download shows up immediately. Injected `walk` and `now` keep it pure:
 * test/storage-cache.test.mjs pins miss/hit/expiry/invalidate with a fake
 * clock and a counting walk.
 */
export function createStorageCache({ walk = storageFor, ttlMs = 60_000, now = () => Date.now() } = {}) {
  let cache = null; // { key, at, value }
  return {
    async get(maps, root) {
      const key = JSON.stringify(maps);
      if (cache && cache.key === key && now() - cache.at < ttlMs) return cache.value;
      const value = await walk(maps, root);
      cache = { key, at: now(), value };
      return value;
    },
    invalidate() { cache = null; },
  };
}
