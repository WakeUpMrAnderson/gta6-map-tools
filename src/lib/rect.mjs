// Rect trimming helpers (BACKLOG item 5) -- pure functions, zero I/O.
//
// WHY THIS EXISTS
// Every registered rect contains void padding: ring expansion in measure.mjs
// walks until it finds an entirely-403 ring, but on the hub-added maps there is
// no 403 boundary -- the CDN just stops serving past 16383 (the z14 world-edge
// coordinate) even at z15, so caribbean-sea's walk void-padded to a 108x128
// rect that is ~70% void. Padding inflates the mirror plan with blank tiles
// and makes the rect read as a strip. The blank tile at zoomMax is ONE
// identical file per map
// (modal md5; measured 2026-10-24 on disk: 2401 B hallownest, 1055 B
// caribbean, 2419 B both onimusha maps), so "uniformly void" is decidable by
// md5 alone, no pixel decoding.
//
// Only world edges refuse (touchesWorldEdge): a rect touching 2^zoomMax-1 may
// be void-walked, but kyoto-imperial-palace's CONTENT legitimately touches
// y8191 at z14, which is not a world edge -- so edges below the world bound
// trim like any other row.

/**
 * The most common non-null hash. Ties keep the first hash to reach its count
 * (insertion order, strict >) -- deterministic, and the content census in
 * measure.mjs already picks its modal the same way. Returns null when no hash
 * repeats: a hash seen once is not evidence of void padding (same threshold
 * the census applies).
 * @param {Array<string|null>} hashes
 * @returns {string|null}
 */
export function modalHashOf(hashes) {
  const counts = new Map();
  let modal = null, maxN = 0;
  for (const h of hashes) {
    if (h === null) continue;
    const n = (counts.get(h) ?? 0) + 1;
    counts.set(h, n);
    if (n > maxN) { maxN = n; modal = h; }
  }
  return maxN >= 2 ? modal : null;
}

/**
 * Drop edge rows/columns whose every tile hashes to the modal (void) hash,
 * until no side is uniformly void. Never drops below 1x1.
 *
 * @param {{minX:number,maxX:number,minY:number,maxY:number}} rect tile coords
 *   at one zoom (callers use zoomMax, where the padding is directly visible)
 * @param {(x:number, y:number) => string|null} hashAt md5 of the tile at (x,y);
 *   null means "unknown/absent", which is NOT void and blocks that side
 * @returns {{rect: {minX:number,maxX:number,minY:number,maxY:number}|null,
 *            modalHash: string|null}} rect null means every tile in the input
 *   was the modal hash -- no content at all, the caller must refuse
 */
export function trimVoidEdges(rect, hashAt) {
  const hashes = [];
  for (let y = rect.minY; y <= rect.maxY; y++)
    for (let x = rect.minX; x <= rect.maxX; x++) hashes.push(hashAt(x, y));
  const modal = modalHashOf(hashes);
  // No repeating hash: nothing is provably void, so nothing may be dropped.
  if (modal === null) return { rect: { ...rect }, modalHash: null };
  const isVoid = (x, y) => hashAt(x, y) === modal;
  const r = { ...rect };
  for (;;) {
    if (r.minX === r.maxX && r.minY === r.maxY) break; // 1x1: never drop further
    let dropped = false;
    if (r.minX < r.maxX && rangeAll(r.minY, r.maxY, (y) => isVoid(r.minX, y))) { r.minX++; dropped = true; }
    if (r.minX < r.maxX && rangeAll(r.minY, r.maxY, (y) => isVoid(r.maxX, y))) { r.maxX--; dropped = true; }
    if (r.minY < r.maxY && rangeAll(r.minX, r.maxX, (x) => isVoid(x, r.minY))) { r.minY++; dropped = true; }
    if (r.minY < r.maxY && rangeAll(r.minX, r.maxX, (x) => isVoid(x, r.maxY))) { r.maxY--; dropped = true; }
    if (!dropped) break;
  }
  // All-void input: every tile equals the modal -> there is no content and the
  // caller must refuse rather than paste a content-free rect.
  for (let y = r.minY; y <= r.maxY; y++)
    for (let x = r.minX; x <= r.maxX; x++)
      if (!isVoid(x, y)) return { rect: r, modalHash: modal };
  return { rect: null, modalHash: modal };
}

// true iff f holds for every point in the inclusive range [a,b] (x fixed by
// the caller's closure). Empty ranges cannot occur: callers guard size 1.
function rangeAll(a, b, f) {
  for (let i = a; i <= b; i++) if (!f(i)) return false;
  return true;
}

/**
 * True iff the rect touches the edge of the tile world at `zoomMax`
 * (0 or 2^zoomMax-1 on either axis). A rect reaching a world corner means the
 * ring walk hit the grid end, not a 403 boundary -- it may have void-walked
 * (observed: caribbean-sea registered maxX=maxY=16383, the last tile of the
 * z14 world).
 */
export function touchesWorldEdge(rect, zoomMax) {
  const last = 2 ** zoomMax - 1;
  return rect.minX === 0 || rect.minY === 0 || rect.maxX === last || rect.maxY === last;
}
