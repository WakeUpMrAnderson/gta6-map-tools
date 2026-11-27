# Phase 3c Implementation Plan

**Objective**: Fix 4 known viewer defects + mirror local pin images (~191 pins)

**Branch**: Create `phase-3c` from `master` (after committing Phase 3b)

---

## Defect 1: Double-click anchor slide (2× click offset)

**Location**: `out/viewer/index.html` lines 705-712 (`dblclick` handler)

**Current behavior**:
```js
cv.addEventListener('dblclick', (e) => {
  zoom = Math.min(Z_MAX, zoom + 1);
  const s = pxPerUnit();
  cx -= (e.clientX - W / 2) / s;
  cy -= (e.clientY - H / 2) / s;
  scheduleDraw();
});
```

**Problem**: The pan delta is converted at the **post-zoom** scale, but it's the wrong algebra. The correct anchor-preserving pan is the wheel's `s0/s1` form:
```
cx += (mx - W/2)/s0 - (mx - W/2)/s1
```
The current dblclick form subtracts `(mx - W/2)/s1` — the clicked point slides by `off * (s1/s0)` screen px = **2× the click offset** for an unclamped +1 step.

**Fix**: Replace dblclick handler with wheel's anchor algebra, clamped to +1 step.

**Test update**: The regression test `i_dblclickZoomsFirst` and the known-defect check `i_wheelAnchorInvariant` pin the current 2× behavior. Update both to expect 0 drift.

---

## Defect 2: Z_MAX clamp pan (double-click at z14 pans anyway)

**Location**: Same `dblclick` handler — the zoom clamps at `Z_MAX` but the pan runs unconditionally.

**Current behavior at z14**:
```js
zoom = Math.min(Z_MAX, zoom + 1);  // zoom stays 14
const s = pxPerUnit();              // s = 256
cx -= (e.clientX - W / 2) / s;     // pan by full click offset
```

**Problem**: Even though no zoom happened, the map pans by the full click offset. This moves the pin out from under the cursor, breaking the 14px hit radius.

**Fix**: Only pan if the zoom actually changed:
```js
const newZoom = Math.min(Z_MAX, zoom + 1);
if (newZoom !== zoom) {
  zoom = newZoom;
  const s = pxPerUnit();
  cx -= (e.clientX - W / 2) / s;
  cy -= (e.clientY - H / 2) / s;
}
scheduleDraw();
```

**Test update**: The known-defect check at `test/coord-conversions.test.mjs:1032-1049` pins this behavior. Update to expect no pan when clamped.

---

## Defect 3: Absent counter never resets per view

**Location**: `out/viewer/index.html` lines 184-186, 197-198, 648-650

**Current behavior**:
```js
let missing = 0;
let requested = 0;
let settled = 0;
// ...
img.onerror = () => { missing++; cache.set(k, null); settled++; scheduleDraw(); };
// ...
stat.innerHTML = inFlight > 0
  ? `loading ${inFlight}… · <span class="err">${missing} absent</span>`
  : `${drawn} tiles · z${z} · <span class="err">${missing} absent</span>`;
```

**Problem**: `missing` only ever increments. After navigating around, it shows "278 absent out of 280" — lifetime out-of-coverage requests, not missing files.

**Fix**: Reset `missing = 0` when a new view is established (in `initView()`, and when zoom/centre changes significantly). Or better: track per-view missing separately from lifetime.

Simplest fix: Reset `missing = 0` in `scheduleDraw()` when `inFlight === 0` (idle) — but that hides the count too soon. Better: reset when the view "settles" — after a pan/zoom ends and all in-flight requests complete.

**Approach**: Add a `viewMissing` counter reset at the start of each draw cycle, and only report `viewMissing` in the status. Keep `missing` as lifetime if desired for debugging.

```js
// In draw(), before the tile loop:
let viewMissing = 0;
// In the tile loop, instead of missing++:
viewMissing++;
// In status line:
`<span class="err">${viewMissing} absent</span>`
```

---

## Defect 4: ~4× tile over-fetch (cull to viewport)

**Location**: `out/viewer/index.html` lines 580-586 (draw window calculation)

**Current behavior**:
```js
const halfX = Math.ceil(W / 2 / scale) + 1;
const halfY = Math.ceil(H / 2 / scale) + 1;
const cxT = cx / Math.pow(2, Z_MAX - zf);
const cyT = cy / Math.pow(2, Z_MAX - zf);

const x0 = Math.floor(cxT - halfX), x1 = Math.ceil(cxT + halfX);
const y0 = Math.floor(cyT - halfY), y1 = Math.ceil(cyT + halfY);
```

**Problem**: The `+1` margin on each side requests ~4× more tiles than the viewport actually shows. At z14: viewport needs ~30 tiles, requests ~120.

**Fix**: Tighten the margin. The `+1` was added for safety against rounding edge cases. Replace with exact coverage:
```js
const halfX = Math.ceil(W / 2 / scale);
const halfY = Math.ceil(H / 2 / scale);
// No +1 margin
const x0 = Math.floor(cxT - halfX), x1 = Math.ceil(cxT + halfX) - 1;
const y0 = Math.floor(cyT - halfY), y1 = Math.ceil(cyT + halfY) - 1;
```

Or compute the exact tile range that intersects the viewport bounds.

**Verification**: `window-truth.mjs` already measures in-viewport coverage. Run it to confirm no regression (MISSING = 0 at every zoom).

---

## Defect 5: Local pin images (mirror ~191 pins)

**Source**: `p.img` URLs in `pins.json` (CDN URLs like `https://media.mapgenie.io/...`)

**Target**: `out/media/<game>/<slug>/<pin-slug>.{jpg,png,webp}`

**Pipeline changes**:

### 5a. Extend `fetch-data.mjs` / new script to download pin images
- Read `out/data/<game>/<slug>/pins.json`
- For each pin with `p.img`, download to `out/media/<game>/<slug>/<id>.<ext>`
- Derive filename from URL or use pin `id` + extension from Content-Type / URL
- Handle 404/errors gracefully (some pins may not have images)

### 5b. Update `build-viewer-data.mjs` to rewrite `p.img` to local paths
- In the payload, change `p.img` from CDN URL to relative path: `../../media/<game>/<slug>/<id>.<ext>`
- Viewer's `showPin()` (line 478-484) already handles `onerror` → remove image, so fallback is automatic

### 5c. Add mirror step for pin images (optional: integrate into `mirror.mjs`)
- New command: `node mirror.mjs --pins <game>/<map>`
- Or extend existing `mirror.mjs` with `--all` flag

---

## Implementation Order

| Step | Task | Files | Tests |
|------|------|-------|-------|
| 1 | Fix double-click anchor (Defect 1) | `out/viewer/index.html` | Update `coord-conversions.test.mjs` known-defect checks |
| 2 | Fix Z_MAX clamp pan (Defect 2) | `out/viewer/index.html` | Update `coord-conversions.test.mjs` known-defect check |
| 3 | Fix absent counter reset (Defect 3) | `out/viewer/index.html` | Manual verify in browser |
| 4 | Fix tile over-fetch (Defect 4) | `out/viewer/index.html` | Run `window-truth.mjs` |
| 5a | Download pin images script | New: `tools/fetch-pin-images.mjs` | Verify download count |
| 5b | Rewrite payload img URLs | `build-viewer-data.mjs` | Verify payload has local paths |
| 5c | Viewer loads local pin images | `out/viewer/index.html` (showPin) | Verify images load in browser |

---

## Test Updates Required

**File**: `test/coord-conversions.test.mjs`

| Check | Current Expectation | New Expectation |
|-------|---------------------|-----------------|
| `i_dblclickZoomsFirst` | Post-zoom scale divisor | Anchor-preserving (wheel s0/s1) |
| `i_wheelAnchorInvariant` (dblclick) | 2× click offset drift | 0 drift |
| Z_MAX clamp pan check (L1032-1049) | Pans by click offset | No pan when zoom clamped |

All 61 invariants × 7 mutants must still pass.

---

## Rollback Plan

Each defect fix is independent. If one breaks something:
- `git checkout out/viewer/index.html` for defects 1-4
- `git checkout build-viewer-data.mjs` for defect 5b
- Pin image downloads are additive (new files only)

---

## Acceptance Criteria

1. **Double-click**: Clicked point stays under cursor (0px drift) at all zooms < Z_MAX
2. **Z_MAX double-click**: No pan, pin under cursor stays clickable
3. **Absent counter**: Shows only current-view missing tiles, resets on navigation
4. **Tile fetch**: Requests ~viewport tiles only (~30 at z14, not ~120)
5. **Pin images**: 191 pin images mirrored, viewer loads them locally, falls back to dots on error

---

## Knowledge Doc Updates

After implementation, update:
- `knowledge/viewer.md` — document the dblclick fix, absent counter, tile culling
- `knowledge/bugs-and-fixes.md` — close the 4 open issues
- `knowledge/coordinate-tests.md` — note the test expectation changes