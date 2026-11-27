// Pure planning helpers for the measure sweep's trim-before-fetch
// (2026-11-07): the /games/ bucket serves tiles far beyond any map's drawn
// content, so the declared bounds can be mostly void padding — fetching all
// of it before the void trim wastes the bulk of the measure time
// (underground-laboratory: 16,384 declared tiles, 4,095 of content). These
// helpers decide WHERE to fetch; the network stays in measure.mjs.
//
// The safety story is deliberately layered in measure.mjs: the void md5 must
// DOMINATE a spread sample before any shrink happens, each edge is walked
// inward on its centre line to the first content tile, a leak ring just
// outside the conservative rect expands again on any served non-void tile,
// the interior-hole refusal still fires, and VERIFY-EXTENT (pins) remains
// the independent backstop for under-measured maps.

/**
 * The void-tile candidate from a sample of md5s: the modal hash, but only
 * when it clearly dominates (default >= 60% of the sample). A map whose
 * padding is heterogeneous (or that is mostly content) yields null and the
 * caller sweeps the full declared rect — the safe answer.
 */
export function voidCandidate(md5s, dominance = 0.6) {
  const list = md5s.filter((h) => h !== null && h !== undefined);
  if (!list.length) return null;
  const counts = new Map();
  for (const h of list) counts.set(h, (counts.get(h) ?? 0) + 1);
  const [best, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return n / list.length >= dominance ? best : null;
}

/**
 * Spread `count` probe points over a rect (a 5x5-ish grid offset inward from
 * the edges, so corners-as-void cannot skew the sample toward the frame).
 * Pure: returns [x, y] pairs, deduplicated, deterministic order.
 */
export function samplePoints(rect, count = 24) {
  const cols = Math.max(2, Math.round(Math.sqrt(count * (rect.maxX - rect.minX + 1) / Math.max(1, rect.maxY - rect.minY + 1))));
  const rows = Math.max(2, Math.ceil(count / cols));
  const pts = [];
  const px = (i) => rect.minX + Math.round(((i + 0.5) * (rect.maxX - rect.minX)) / cols);
  const py = (j) => rect.minY + Math.round(((j + 0.5) * (rect.maxY - rect.minY)) / rows);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const p = [px(i), py(j)];
    if (!pts.some(([x, y]) => x === p[0] && y === p[1])) pts.push(p);
  }
  return pts.slice(0, Math.max(count, 4));
}

/** Rect union: the smallest rect covering both (null-safe on either side). */
export function unionRect(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return {
    minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX),
    minY: Math.min(a.minY, b.minY), maxY: Math.max(a.maxY, b.maxY),
  };
}

/** Is `p` strictly outside `rect` (not on its border)? */
export const outsideRect = (rect, p) =>
  p.x < rect.minX || p.x > rect.maxX || p.y < rect.minY || p.y > rect.maxY;

/**
 * extend-rect.mjs's candidate formula, extracted so measure.mjs's pin-driven
 * extent (2026-11-17) and extend-rect share one implementation: rect ∪ pin
 * bbox, padded `pad` z-units. The east/south bounds reproduce the shipped
 * math literally -- max(rectEdge + 1, maxPin) - 1 + pad -- including its
 * off-by-design quirk (a pin-defined east edge gets pad-1 beyond the pin
 * tile); changing that formula changes every map extent, so parity is
 * pinned by test/extent.test.mjs against the measured Hyrule numbers.
 * `pinCells` are floor()'d tile coords at the rect's zoom. No pins -> a copy
 * of rect.
 */
export function pinCandidateRect(rect, pinCells, pad = 2) {
  if (!pinCells?.length) return { ...rect };
  let minX = rect.minX, east = rect.maxX + 1, minY = rect.minY, south = rect.maxY + 1;
  for (const p of pinCells ?? []) {
    if (p.x < minX) minX = p.x;
    if (p.x > east) east = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > south) south = p.y;
  }
  return {
    minX: minX - pad,
    maxX: east - 1 + pad,
    minY: minY - pad,
    maxY: south - 1 + pad,
  };
}

/** How many payload points sit outside the mirrored rect -- the hub's
 *  auto-extension trigger (points carry float x/y in the rect's own zoom
 *  space; mirror.mjs computes the same count from pins.json at zoomMax). */
export function countPointsOutside(points, rect) {
  let n = 0;
  for (const p of points ?? []) if (outsideRect(rect, p)) n++;
  return n;
}

/**
 * The map's own pins as finite numeric {longitude, latitude} pairs -- the
 * input for pinCandidateRect's extent bound. grand-theft-auto-6 (map 1100)
 * serves longitude/latitude as STRINGS ("0.6322...") where every older map
 * serves numbers; Number.isFinite on the raw value filtered out all 4061
 * pins and silently disabled the pin-driven extent (three measure runs
 * measured a 0-pin rect, 2026-11-28). Coerce first, then range-check:
 * strings parse, junk still drops. Pure; pinned in test/extent.test.mjs.
 */
export function pinLatLngs(locations) {
  const out = [];
  for (const l of locations ?? []) {
    // Number(null) is 0, not NaN -- a null coordinate must drop, not become a
    // pin on the equator. `== null` also covers undefined.
    if (l?.longitude == null || l?.latitude == null) continue;
    const longitude = Number(l.longitude);
    const latitude = Number(l.latitude);
    if (Number.isFinite(longitude) && Number.isFinite(latitude)) out.push({ longitude, latitude });
  }
  return out;
}

/**
 * Whether a pin-driven candidate stays within `cap` tiles of the walked rect
 * on every side. Beyond the cap the expansion is left to the hub's add-time
 * auto-extension, which fails soft (an extend-rect refusal logs and the add
 * completes) -- a bogus far-off site pin would otherwise balloon the measure
 * sweep into hours of probing and a 403 refusal (the hardening this guard
 * exists for, 2026-11-17). Pure; pinned in test/extent.test.mjs.
 */
export function expansionWithinCap(rect, cand, cap) {
  return rect.minX - cand.minX <= cap
    && cand.maxX - rect.maxX <= cap
    && rect.minY - cand.minY <= cap
    && cand.maxY - rect.maxY <= cap;
}
