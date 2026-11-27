// The served zoom ladder: page zoom declarations are UI facts, the CDN decides.
//
// WHY THIS EXISTS
// A map page's tile_sets[] entry declares `min_zoom`/`max_zoom`, but the CDN
// serves what it serves -- observed 2026-11-05 on
// castlevania-belmonts-curse/streets-of-paris (map 1052): the page declared
// max_zoom 15 while a sibling field, `tiles_max_zoom: 14`, named the real top,
// and every z15 tile 403s (S3 AccessDenied). measure.mjs probed its seed
// spiral at the declared 15, found nothing in 32 rings, and refused a map
// whose z14 content sits exactly where the live site fetches it.
//
// The rule: neither field is trusted. The page's declarations become a
// CANDIDATE list (hint-priority: tiles_max_zoom, then the largest bounds key,
// then max_zoom -- the hint first because it is the most specific field and
// probing it first spares the wasted candidate); a probe at each candidate
// finds the served top; a per-rung walk down from the found tile's ancestors
// measures the served bottom; any hit BELOW a miss proves a mid-pyramid hole,
// which the registry cannot represent and the caller must refuse.
//
// Assumption (already load-bearing elsewhere -- sweep.mjs's shiftRectUp
// containment argument): within the served pyramid, the ancestor of a served
// tile is served. The z15 case shows the assumption does NOT reach above the
// served top -- which is exactly why the top is probed, never derived. Every
// rung is HEADed regardless; nothing below a miss is assumed absent until
// probed.

/**
 * The candidate zooms one page tile-set entry declares, ordered for probing.
 *
 * `top` is the probe order for the served top: the `tiles_max_zoom` hint
 * first (when present), then every other distinct candidate descending (the
 * largest `bounds` key, then `max_zoom`). `bottom` is the lowest zoom the
 * page claims anything for -- the walk-down bound (declared `min_zoom`
 * vs the smallest bounds key, whichever is lower).
 *
 * @param {object} set a page tile_sets[] entry (raw fields, may lack any of them)
 * @returns {{ top: number[], bottom: number|null }}
 */
export function zoomCandidates(set) {
  const hint = Number.isFinite(set.tiles_max_zoom) ? set.tiles_max_zoom : null;
  const tops = new Set();
  if (hint !== null) tops.add(hint);
  const boundsKeys = Object.keys(set.bounds ?? {})
    .map(Number)
    .filter(Number.isFinite);
  if (boundsKeys.length) tops.add(Math.max(...boundsKeys));
  if (Number.isFinite(set.max_zoom)) tops.add(set.max_zoom);
  const rest = [...tops].filter((z) => z !== hint).sort((a, b) => b - a);
  const top = hint !== null ? [hint, ...rest] : rest;
  const bottoms = [];
  if (Number.isFinite(set.min_zoom)) bottoms.push(set.min_zoom);
  if (boundsKeys.length) bottoms.push(Math.min(...boundsKeys));
  return { top, bottom: bottoms.length ? Math.min(...bottoms) : null };
}

/**
 * Tiles of one Chebyshev shell at distance d around a single tile.
 * Shell d=1 is the 8 neighbors, d=2 the 16 around those -- shells never
 * overlap for a 1x1 box, and the center tile is never included.
 * @returns {Array<[number, number]>} [x, y] in map coordinates
 */
export function ringTiles(x, y, d) {
  const cells = [];
  for (let a = x - d; a <= x + d; a++) cells.push([a, y - d], [a, y + d]);
  for (let b = y - d + 1; b <= y + d - 1; b++) cells.push([x - d, b], [x + d, b]);
  return cells;
}

/**
 * A cheap presence probe at one zoom: the seed tile plus `rings` quick
 * shells, so "seed slightly off-content" (the case the measure spiral
 * exists for) still reads as a hit while an unserved zoom costs ~1+8r
 * probes, not a full spiral.
 *
 * @param {object} args
 *   zoom       the zoom to probe
 *   seedAt     (z) => [x, y] the start coordinate's tile at that zoom
 *   probe      async (z, x, y) => boolean -- true when the CDN serves the tile
 *   rings      shell depth (default 3)
 * @returns {Promise<Array<[number, number]>>} the hit tiles ([] when none)
 */
export async function quickSeedProbe({ zoom, seedAt, probe, rings = 3 }) {
  const [sx, sy] = seedAt(zoom);
  if (await probe(zoom, sx, sy)) return [[sx, sy]];
  for (let d = 1; d <= rings; d++) {
    const hits = [];
    for (const [x, y] of ringTiles(sx, sy, d)) {
      if (await probe(zoom, x, y)) hits.push([x, y]);
    }
    if (hits.length) return hits;
  }
  return [];
}

/**
 * The served zoom range below a found top, measured one rung at a time.
 *
 * Walks down from `top` through the found hit tile's ancestors (per-coordinate
 * right-shift; axis order is the caller probe's business). Every rung down to
 * `bottom` is probed even past the first miss, so a true bottom and a
 * mid-pyramid hole are distinguished: `hole` names the first unserved rung
 * only when a SERVED rung exists below it (the caller must refuse -- a holey
 * pyramid cannot be planned); misses that simply reach `bottom` are the
 * pyramid's true bottom, and `min` is the lowest contiguous served rung.
 *
 * @param {object} args
 *   top      the served top zoom (already found by a probe)
 *   seedHit  [x, y] a served tile at `top`
 *   bottom   the lowest zoom worth probing (the page's bottom candidate)
 *   probe    async (z, x, y) => boolean
 * @returns {Promise<{min: number, max: number, hole: number|null}>}
 */
export async function servedZoomRange({ top, seedHit, bottom, probe }) {
  let min = top;
  let firstMiss = null;
  let hitBelowMiss = false;
  for (let z = top - 1; z >= bottom; z--) {
    const shift = top - z;
    const served = await probe(z, seedHit[0] >> shift, seedHit[1] >> shift);
    if (served) {
      if (firstMiss === null) min = z;
      else hitBelowMiss = true;
    } else if (firstMiss === null) {
      firstMiss = z;
    }
  }
  return { min, max: top, hole: firstMiss !== null && hitBelowMiss ? firstMiss : null };
}
