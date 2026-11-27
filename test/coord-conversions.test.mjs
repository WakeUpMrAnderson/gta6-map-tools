// Regression tests for the viewer's coordinate conversions.
//
//   Run:  node --test test/coord-conversions.test.mjs
//         (on git-bash/MSYS `node --test test/` resolves the trailing-slash dir
//          as a module and fails; use the file path or a quoted glob.)
//
// Deps: none. node:test + node:assert, both built in. ~50ms, no browser, no
// server, no fixtures, no files read. Pure arithmetic -- because the geometry is
// pure arithmetic, and this bug was never findable by looking at the page.
//
// WHY THIS EXISTS
// The project's worst bug (fixed in 0b3064b) multiplied z14 tile UNITS by screen
// px per LOD TILE. Tiles were then spaced 2^(Z_MAX-z) too far apart -- 4x at
// z12, 2x at z13, 1x at z14 -- so most of the viewport was bare #0a0a0c
// background. It was invisible at z14 (factor 1), and the legend region fill
// covered ~98% of the viewport at lower zooms, so screenshots looked plausible.
// Only arithmetic catches it. This file IS that arithmetic, pinned.
//
// ---------------------------------------------------------------------------
// !!!!! KEEP IN SYNC WITH out/viewer/index.html !!!!!
// Everything under "IMPLEMENTATIONS" mirrors the viewer. Line refs are to the
// data-driven out/viewer/index.html (Phase 3a, 643 lines); the drift guard at
// the bottom re-verifies the formulas AND the payload wiring, so a stale ref
// here fails rather than lying:
//   L106-111    BASE / RECT / Z_MIN / Z_MAX / Z_USABLE / LAYERS -- payload-filled
//   L160-163    overlayXY()          z14-unit point -> screen px
//   L165        drawOverlay(zoom, scale)
//   L298-306    Z_USABLE source note, minZoomFor(), fitZoom()
//   L331-340    tileOrigin()         LOD tile -> screen px (L335 = perZ14 divisor)
//   L349-360    draw(): lodZoom, zf, scale, cxT/cyT, x0/x1/y0/y1
//   L413        drawImage(img, px, py, scale + 1, scale + 1)
//   L420        drawOverlay(zoom, scale)  -- the true fractional zoom
//   L440-442    pxPerUnit()          THE px <-> z14-unit factor
//   L446-448    pxPerTile(z)         LOD sizing ONLY, never cx/cy deltas
//   L454-461    pointermove pan
//   L466-477    wheel: s0/s1 at the true fractional zoom, anchor held
//   L479-486    dblclick: anchor-preserving s0/s1, no pan when zoom is clamped
//   L491-500    pointerup pin hit-test (inline pxPerUnit, tol = 14 screen px)
//   L575-588    applyOverlay(): BASE/RECT/Z_MIN/Z_MAX/Z_USABLE/TILE <- payload
// If you change any of those, change these and say so in the commit message.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { lngLatToTile } from '../src/lib/overlay.mjs';
import { outPath } from '../src/lib/paths.mjs';

// ============================================================================
// CONSTANTS  (declared L106-111, filled from the payload L575-584)
// ============================================================================
// The data-driven viewer declares these zeroed and installs them in
// applyOverlay() from the overlay payload -- no per-map literals left in
// index.html. The values below are the ones the Hallownest payload carries
// (out/viewer/maps/hollow-knight/hallownest/overlay.js): the constants
// drift-guard test checks them against that payload, and SYNC_MAP checks that
// index.html reads d.zoomMin / d.zoomMax / d.zUsable / (d.tileSize ?? 256).
const TILE = 256;         // payload: d.tileSize ?? 256   (L584)  px per tile at Z_MAX
const Z_MIN = 8;          // payload: d.zoomMin           (L579)  LOD clamp: the pyramid's bottom level
const Z_USABLE = 12;      // payload: d.zUsable           (L581)  fit floor returned by minZoomFor()
// NOTE: Z_MIN and Z_USABLE are DIFFERENT constants and mean different things.
// Z_MIN bounds which tile levels can ever be requested; Z_USABLE is how far the
// interaction lets you zoom out, because below z12 the map CONTENT (as opposed
// to the tile rectangle) does not fill the window. They must not be conflated.
const Z_MAX = 14;         // payload: d.zoomMax           (L580)  the canonical CRS everything is stored in

// Viewport measured in the project's own notes.
const W = 1264, H = 625;
// Centre of the true z14 coverage rect {minX 8142, maxX 8178, minY 8147, maxY 8171} -- payload.rect,
// pinned by the drift guard. (Trimmed from the ring-walk boundary 8128..8191/8131..8189 to the
// content bbox in the BACKLOG-5 void-edge trim; the boundary proved presence, the trim proves content.
// Widened ±2-3 tiles on all sides by the 2026-11-17 pin-driven extension: 9 hallownest pins sat
// outside the trimmed rect -- centre-preserving, so CX/CY are unchanged.)
const CX = 8160.5, CY = 8159.5;
// Zooms under test. Deliberately dense around the .5 boundaries at 12.5 and
// 13.4/13.5/13.6, where LOD rounding changes behaviour.
const ZOOMS = [8, 10.5, 11.25, 12, 12.5, 13, 13.4, 13.5, 13.6, 14];
const LOD_LEVELS = [8, 10, 12, 13, 14];
// Cursor positions for anchor invariance: a corner, dead centre, far corner --
// so a bug that only manifests away from centre cannot hide.
const ANCHORS = [[100, 80], [632, 312], [1200, 560]];
// deltaY values for wheel steps; the outer pair spans a full +/-1.0 zoom step.
const WHEEL_DY = [-454.54545454545, -100, -40, 40, 100, 454.54545454545];

// ============================================================================
// IMPLEMENTATIONS
// Each impl is a complete, self-consistent copy of the viewer's geometry keyed by
// function, so a mutation is a one-line override and the SAME invariant battery
// can be run against both. GOOD mirrors index.html exactly; the MUTANTS are the
// historical bugs, kept only so the suite can prove it would catch them return.
// ============================================================================

/** Shared base: an exact transcription of out/viewer/index.html, keyed by
 *  function. GOOD is this base unmutated; each mutant is this base with ONE
 *  override, so a mutation is a one-line diff and every mutant keeps all the
 *  other behaviour identical. That is what makes "the same invariant battery
 *  catches GOOD but rejects the mutant" a meaningful statement.
 *
 *  Line refs are to the data-driven out/viewer/index.html (Phase 3a, 643
 *  lines). GOOD_DEFAULTS fixes the constants to the payload values that
 *  applyOverlay() installs (L579-584) -- the viewer gates every consumer
 *  behind `ready`, so all arithmetic under test runs with exactly these. */
const GOOD_DEFAULTS = {
  TILE, Z_MIN, Z_MAX, Z_USABLE,
  minZoomFor: () => Z_USABLE,                      // L301-303
  fitZoom: () => Math.max(Z_MIN, Z_USABLE),        // L304-306
  // L349: tile LOD is rounded and clamped.
  lodZoom: (zoom) => Math.max(Z_MIN, Math.min(Z_MAX, Math.round(zoom))),
  // L351-352: zf IS that integer; scale is px per LOD tile at FRACTIONAL zoom.
  drawScale: (zoom, zf) => TILE * Math.pow(2, zoom - zf),
  // L446-448. LOD sizing only. NEVER for cx/cy deltas.
  pxPerTile: (zoom, z) => TILE * Math.pow(2, zoom - z),
  // L440-442. Screen px per z14 tile-UNIT at the current zoom. The single source
  // of truth for anything turning a screen delta into a cx/cy delta.
  pxPerUnit(zoom) { return TILE * Math.pow(2, zoom - Z_MAX); },
  // L354-360: the tile window draw() requests. Exact viewport coverage since
  // Phase 3c (was: ceil(half)+1 margin, ~4x over-fetch).
  drawWindow(view) {
    const zf = this.lodZoom(view.zoom);
    const scale = this.drawScale(view.zoom, zf);
    const halfX = view.W / 2 / scale;
    const halfY = view.H / 2 / scale;
    const cxT = view.cx / Math.pow(2, Z_MAX - zf);
    const cyT = view.cy / Math.pow(2, Z_MAX - zf);
    return {
      zf, scale,
      x0: Math.floor(cxT - halfX), x1: Math.ceil(cxT + halfX) - 1,
      y0: Math.floor(cyT - halfY), y1: Math.ceil(cyT + halfY) - 1,
    };
  },
  // L331-340. LOD tile (z,x,y) -> screen px of its top-left.
  // cx/cy are in z14 units and so are wx/wy, so the multiplier must be px per z14
  // UNIT = perTile / 2^(Z_MAX - z). Dropping that divisor IS the original bug.
  tileOrigin(z, x, y, view) {
    const s = Z_MAX - z;
    const wx = x << s, wy = y << s;                       // -> z14 units
    const perTile = this.pxPerTile(view.zoom, z);         // px per tile
    const perZ14 = perTile / (1 << s);                    // px per z14 UNIT
    return [(wx - view.cx) * perZ14 + view.W / 2, (wy - view.cy) * perZ14 + view.H / 2];
  },
  // L420: draw() passes the TRUE fractional zoom, not zf.
  drawOverlayZoom: (zoom) => zoom,
  // L160-163.
  overlayXY(pt, zoom, view) {
    const s = this.pxPerUnit(zoom);
    return [(pt.x - view.cx) * s + view.W / 2, (pt.y - view.cy) * s + view.H / 2];
  },
  // L496-498. Screen px -> z14 units. Pin hit-test.
  screenToUnits(sx, sy, view) {
    const s = this.pxPerUnit(view.zoom);
    return [(sx - view.W / 2) / s + view.cx, (sy - view.H / 2) / s + view.cy];
  },
  // L500. Hit tolerance: a constant 14 screen px, expressed in z14 units.
  hitTolerance(zoom) { return 14 / this.pxPerUnit(zoom); },
  // L454-461. Drag pan.
  panBy(view, dxPx, dyPx) {
    const s = this.pxPerUnit(view.zoom);
    return { ...view, cx: view.cx - dxPx / s, cy: view.cy - dyPx / s };
  },
  // L466-477. Wheel: hold the cursor's map point fixed across the zoom change,
  // taking BOTH s0 and s1 at the true fractional zoom.
  wheelZoom(view, mx, my, deltaY) {
    const s0 = this.pxPerUnit(view.zoom);
    const zoom = Math.max(this.fitZoom(), Math.min(Z_MAX, view.zoom - deltaY * 0.0022));
    const s1 = this.pxPerUnit(zoom);
    return {
      ...view, zoom,
      cx: view.cx + (mx - view.W / 2) / s0 - (mx - view.W / 2) / s1,
      cy: view.cy + (my - view.H / 2) / s0 - (my - view.H / 2) / s1,
    };
  },
  // L705-712. Double-click: anchor-preserving s0/s1 algebra (same as wheel).
  // Only pans if the zoom actually changed — at Z_MAX, no pan, so the pin under
  // the cursor stays clickable.
  dblclickZoom(view, mx, my) {
    const newZoom = Math.min(Z_MAX, view.zoom + 1);
    if (newZoom === view.zoom) return { ...view };
    const s0 = this.pxPerUnit(view.zoom);
    const s1 = this.pxPerUnit(newZoom);
    return {
      ...view, zoom: newZoom,
      cx: view.cx + (mx - view.W / 2) / s0 - (mx - view.W / 2) / s1,
      cy: view.cy + (my - view.H / 2) / s0 - (my - view.H / 2) / s1,
    };
  },
};

/** Build an impl: GOOD_DEFAULTS + overrides. */
const impl = (over) => Object.assign(Object.create(GOOD_DEFAULTS), over);

// --- GOOD: index.html, unmutated --------------------------------------------
const GOOD = impl({});

// --- MUTANTS ---------------------------------------------------------------
const MUTANTS = {
  // M1: THE bug from 0b3064b -- tileOrigin multiplies by px per LOD TILE.
  'tileOrigin multiplies z14 units by px per TILE': impl({
    tileOrigin(z, x, y, view) {
      const s = Z_MAX - z;
      const perTile = TILE * Math.pow(2, view.zoom - z);   // missing / (1 << s)
      return [((x << s) - view.cx) * perTile + view.W / 2, ((y << s) - view.cy) * perTile + view.H / 2];
    },
  }),

  // M2: the same wrong factor in the interaction handlers.
  'pan/wheel/dblclick divide by px per TILE': impl({
    pxPerUnit(zoom) { return TILE * Math.pow(2, zoom - this.lodZoom(zoom)); },
  }),

  // M3: wheel rounds each end of the step independently (the pre-fix s0/s1).
  'wheel rounds s0 and s1 to the LOD zoom separately': impl({
    wheelZoom(view, mx, my, deltaY) {
      const s0 = TILE * Math.pow(2, view.zoom - this.lodZoom(view.zoom));
      const zoom = Math.max(this.fitZoom(), Math.min(Z_MAX, view.zoom - deltaY * 0.0022));
      const s1 = TILE * Math.pow(2, zoom - this.lodZoom(zoom));
      return {
        ...view, zoom,
        cx: view.cx + (mx - view.W / 2) / s0 - (mx - view.W / 2) / s1,
        cy: view.cy + (my - view.H / 2) / s0 - (my - view.H / 2) / s1,
      };
    },
  }),

  // M4: double-click converts the delta at the PRE-zoom scale.
  'double-click pans at the pre-zoom scale': impl({
    dblclickZoom(view, mx, my) {
      const s = this.pxPerUnit(view.zoom);               // pre-zoom, not post
      return {
        ...view, zoom: Math.min(Z_MAX, view.zoom + 1),
        cx: view.cx - (mx - view.W / 2) / s,
        cy: view.cy - (my - view.H / 2) / s,
      };
    },
  }),

  // M5: drawOverlay(zf, ...) instead of drawOverlay(zoom, ...).
  'drawOverlay receives the LOD zoom': impl({
    drawOverlayZoom: (zoom) => Math.max(Z_MIN, Math.min(Z_MAX, Math.round(zoom))),
  }),

  // M6: the classic slip -- px per unit hardcoded to px per tile at Z_MAX.
  'pxPerUnit ignores the zoom entirely': impl({
    pxPerUnit: () => TILE,
  }),

  // M7: THE WHOLE VIEWER AS IT ACTUALLY WAS at 0b3064b~1, transcribed verbatim
  // from git show 0b3064b~1:out/viewer/index.html -- all four defects at once,
  // in the original (indented/ugly) shape rather than as isolated mutations:
  //   tileOrigin  L310-318  multiplies z14 units by `scale` (px per TILE)
  //   pointermove L374-381  divides the drag delta by px per TILE
  //   wheel       L386-396  rounds `before` and `zoom` SEPARATELY into s0 and s1
  //   dblclick    L398-403  pans FIRST at the pre-zoom scale, then zooms
  //   drawOverlay L356      called with zf (the LOD zoom), not zoom
  'VERBATIM out/viewer/index.html at 0b3064b~1 (pre-fix)': impl({
    tileOrigin(z, x, y, view) {
      const s = Z_MAX - z;
      const wx = x << s, wy = y << s;                       // z14 units
      const scale = TILE * Math.pow(2, view.zoom - z);      // screen px per tile
      return [(wx - view.cx) * scale + view.W / 2, (wy - view.cy) * scale + view.H / 2];
    },
    pxPerUnit(zoom) { return TILE * Math.pow(2, zoom - this.lodZoom(zoom)); },
    wheelZoom(view, mx, my, deltaY) {
      const before = view.zoom;
      const zoom = Math.max(this.fitZoom(), Math.min(Z_MAX, view.zoom - deltaY * 0.0022));
      const s0 = TILE * Math.pow(2, before - this.lodZoom(before));
      const s1 = TILE * Math.pow(2, zoom - this.lodZoom(zoom));
      return {
        ...view, zoom,
        cx: view.cx + (mx - view.W / 2) / s0 - (mx - view.W / 2) / s1,
        cy: view.cy + (my - view.H / 2) / s0 - (my - view.H / 2) / s1,
      };
    },
    // Pre-fix order: pan at the pre-zoom scale, THEN apply the zoom.
    dblclickZoom(view, mx, my) {
      const s = this.pxPerUnit(view.zoom);
      return {
        ...view,
        cx: view.cx - (mx - view.W / 2) / s,
        cy: view.cy - (my - view.H / 2) / s,
        zoom: Math.min(Z_MAX, view.zoom + 1),
      };
    },
    drawOverlayZoom(zoom) { return this.lodZoom(zoom); },
  }),
};

// ============================================================================
// INVARIANTS
// Each returns null on pass or a human-readable failure string. Run against every
// impl, so one statement proves GOOD is right AND each mutant is caught. No
// node:assert in here on purpose -- the harness needs the reason, not a throw.
// ============================================================================

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
/** cmp2: null when the pairs match, else a printable difference. */
const cmp2 = (a, b, eps = 1e-9) =>
  near(a[0], b[0], eps) && near(a[1], b[1], eps)
    ? null
    : `got [${a.map((v) => v.toFixed(6))}] want [${b.map((v) => v.toFixed(6))}]`;

/** gapWidth: total length of [0, limit] left uncovered by a set of intervals. */
function gapWidth(intervals, limit) {
  let end = 0, gap = 0;
  for (const [a, b] of [...intervals].sort((p, q) => p[0] - q[0])) {
    if (a > end) gap += Math.min(a, limit) - end;
    end = Math.max(end, b);
  }
  if (end < limit) gap += limit - end;
  return gap;
}

// I1 -- pxPerUnit has the right value at every zoom.
const i_pxPerUnitValues = (I) => {
  const want = { 8: 4, 9: 8, 10: 16, 11: 32, 12: 64, 13: 128, 14: 256 };
  for (const z of Object.keys(want)) {
    if (!near(I.pxPerUnit(+z), want[z])) return `pxPerUnit(${z}) = ${I.pxPerUnit(+z)}, want ${want[z]}`;
  }
  // Fractional: px per z14 UNIT = 256 * 2^(z-14), NOT 256 * 2^(z - lod).
  if (!near(I.pxPerUnit(12.5), 256 * 2 ** -1.5)) return `pxPerUnit(12.5) = ${I.pxPerUnit(12.5)}`;
  if (!near(I.pxPerUnit(13.5), 256 * 2 ** -0.5)) return `pxPerUnit(13.5) = ${I.pxPerUnit(13.5)}`;
  return null;
};

// I2 -- pxPerUnit and pxPerTile are genuinely different units below Z_MAX.
// Catches the conflation itself, before it can propagate.
const i_unitsDistinctFromTiles = (I) => {
  for (const zoom of ZOOMS) {
    const z = I.lodZoom(zoom);
    if (z >= Z_MAX) continue;
    if (I.pxPerUnit(zoom) === I.pxPerTile(zoom, z)) return `zoom ${zoom}: pxPerUnit == pxPerTile(${z})`;
    if (!near(I.pxPerUnit(zoom) * 2 ** (Z_MAX - z), I.pxPerTile(zoom, z))) {
      return `zoom ${zoom}: pxPerUnit * 2^(Z_MAX-${z}) != pxPerTile(${z})`;
    }
  }
  return null;
};

// I3 -- THE SPACING ASSERTION. Adjacent same-LOD tiles are exactly one drawn tile
// width apart, so the grid has neither gaps nor overlap. At integer zoom
// drawImage draws `scale` = 256px wide, so the pitch is 256px at z12, z13 AND
// z14: it does NOT shrink with zoom, because a z12 tile covers 4x the ground but
// is still drawn 256px wide. (64/128/256 is px per z14 UNIT at those zooms --
// a different quantity; 0b3064b records the measured before->after pitch:
// z12 1024->256, z13 512->256, z14 256->256.)
const i_tilePitch = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const z = I.lodZoom(zoom);
    const scale = I.drawScale(zoom, z);
    const [ax, ay] = I.tileOrigin(z, 40, 40, view);
    const [bx, by] = I.tileOrigin(z, 41, 40, view);
    const [cx2, cy2] = I.tileOrigin(z, 40, 41, view);
    if (!(bx > ax && cy2 > ay)) return `zoom ${zoom}: tile ordering inverted`;
    if (!near(bx - ax, scale, 1e-6)) return `zoom ${zoom}: x pitch ${(bx - ax).toFixed(3)}px, want ${scale.toFixed(3)}px`;
    if (!near(cy2 - ay, scale, 1e-6)) return `zoom ${zoom}: y pitch ${(cy2 - ay).toFixed(3)}px, want ${scale.toFixed(3)}px`;
  }
  return null;
};

// I4 -- the same invariant spelled out as literal pixels at z12/z13/z14.
const i_tilePitchIs256AtEveryZoom = (I) => {
  for (const z of [12, 13, 14]) {
    const view = { cx: CX, cy: CY, zoom: z, W, H };
    const [ax, ay] = I.tileOrigin(z, 40, 40, view);
    const bx = I.tileOrigin(z, 41, 40, view)[0];
    const by = I.tileOrigin(z, 40, 41, view)[1];
    if (!near(bx - ax, 256, 1e-6)) return `z${z}: x pitch ${(bx - ax).toFixed(3)}px, want 256px`;
    if (!near(by - ay, 256, 1e-6)) return `z${z}: y pitch ${(by - ay).toFixed(3)}px, want 256px`;
  }
  return null;
};

// I5 -- tileOrigin == overlayXY on the shifted z14-unit point. Two independent
// code paths, same screen position. Any divisor slip breaks this.
const i_tileOriginMatchesOverlay = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    for (const z of LOD_LEVELS) {
      if (z > I.lodZoom(zoom) + 1) continue;          // LODs never requested here
      const s = Z_MAX - z;
      for (const [x, y] of [[0, 0], [7, 9], [40, 40]]) {
        const pt = { x: x << s, y: y << s };
        const bad = cmp2(I.tileOrigin(z, x, y, view), I.overlayXY(pt, I.drawOverlayZoom(zoom), view), 1e-9);
        if (bad) return `zoom ${zoom} tile(${x},${y}) at z${z}: ${bad}`;
      }
    }
  }
  return null;
};

// I6 -- round trip: tileOrigin -> screen -> z14 units recovers x<<s, y<<s.
const i_roundTrip = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    for (const z of LOD_LEVELS) {
      const s = Z_MAX - z;
      for (const [x, y] of [[0, 0], [1, 0], [0, 1], [13, 21], [63, 58]]) {
        const [px, py] = I.tileOrigin(z, x, y, view);
        const [ux, uy] = I.screenToUnits(px, py, view);
        if (!near(ux, x << s, 1e-6)) return `zoom ${zoom} z${z} tile(${x},${y}): x ${ux} != ${x << s}`;
        if (!near(uy, y << s, 1e-6)) return `zoom ${zoom} z${z} tile(${x},${y}): y ${uy} != ${y << s}`;
      }
    }
  }
  return null;
};

// I7 -- viewport coverage. draw() sizes its request window from `scale` but
// positions tiles with tileOrigin(); if those disagree the viewport has holes and
// the rest of the window is bare background. This is the direct symptom 0b3064b
// measured (2 of 144 tiles on screen).
const i_noGapsInViewport = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const { zf, scale, x0, x1, y0, y1 } = I.drawWindow(view);
    const rows = new Map(), cols = new Map();
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const [px, py] = I.tileOrigin(zf, x, y, view);
        if (px >= view.W || px + scale <= 0 || py >= view.H || py + scale <= 0) continue;
        if (!rows.has(y)) rows.set(y, []);
        if (!cols.has(x)) cols.set(x, []);
        rows.get(y).push([px, px + scale]);
        cols.get(x).push([py, py + scale]);
      }
    }
    for (const [y, iv] of rows) {
      const g = gapWidth(iv, view.W);
      if (g > 1e-6) return `zoom ${zoom} row ${y}: ${g.toFixed(1)}px of background between tiles`;
    }
    for (const [x, iv] of cols) {
      const g = gapWidth(iv, view.H);
      if (g > 1e-6) return `zoom ${zoom} col ${x}: ${g.toFixed(1)}px of background between tiles`;
    }
  }
  return null;
};

// I8 -- drawOverlay gets the true fractional zoom. Passing the LOD zoom scales
// every overlay point by 2^(zoom - lodZoom) and desyncs pin drawing from the pin
// hit-test, which already used the true zoom.
const i_overlayUsesTrueZoom = (I) => {
  for (const zoom of ZOOMS) {
    if (!Number.isInteger(zoom) && I.drawOverlayZoom(zoom) !== zoom) {
      return `drawOverlayZoom(${zoom}) = ${I.drawOverlayZoom(zoom)}, want ${zoom}`;
    }
    const ratio = Math.pow(2, zoom - I.lodZoom(zoom));
    if (ratio > Math.SQRT2 + 1e-12) return `zoom ${zoom}: overlay inflation ${ratio} exceeds sqrt(2)`;
    if (Number.isInteger(zoom) && !near(ratio, 1)) return `zoom ${zoom}: integer zoom inflated by ${ratio}`;
  }
  return null;
};

// I9 -- a pin is drawn and hit-tested at the same place, within the 14px
// tolerance. This is what makes pins clickable at fractional zoom.
const i_pinDrawMatchesHitTest = (I) => {
  const pins = [{ x: 8128, y: 8131 }, { x: 8160.4, y: 8161.1 }, { x: 8200, y: 8190 }];
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const tol = I.hitTolerance(zoom);
    if (!near(tol * I.pxPerUnit(zoom), 14, 1e-9)) return `zoom ${zoom}: hit tolerance is not 14 screen px`;
    for (const p of pins) {
      const [px, py] = I.overlayXY(p, I.drawOverlayZoom(zoom), view);   // drawn
      const [tx, ty] = I.screenToUnits(px, py, view);                   // hit-tested
      const d = Math.hypot(p.x - tx, p.y - ty);
      if (d > tol) return `zoom ${zoom} pin(${p.x},${p.y}): drawn-vs-tested ${d.toFixed(3)} units > tol ${tol.toFixed(3)}`;
    }
  }
  return null;
};

// I10 -- and the tolerance is tight enough that the LOD-zoom error cannot hide
// inside it. Guards I9 against being vacuously true.
const i_pinToleranceIsTight = (I) => {
  for (const zoom of [12.5, 13.5]) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const lod = I.lodZoom(zoom);
    if (lod === zoom) return `zoom ${zoom}: lodZoom is a no-op here, test too weak`;
    const tol = I.hitTolerance(zoom);
    const p = { x: 8200, y: 8190 };
    const [dx, dy] = I.overlayXY(p, lod, view);      // drawn at the LOD zoom
    const [tx, ty] = I.screenToUnits(dx, dy, view);   // hit-tested at true zoom
    if (Math.hypot(p.x - tx, p.y - ty) <= tol) {
      return `zoom ${zoom}: LOD-zoom drawing stayed within tolerance, I9 is vacuous`;
    }
  }
  return null;
};

// I11 -- pan converts screen px with pxPerUnit.
const i_panUsesPxPerUnit = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const after = I.panBy(view, 100, 60);
    if (!near(view.cx - after.cx, 100 / I.pxPerUnit(zoom), 1e-9)) {
      return `zoom ${zoom}: x moved ${(view.cx - after.cx).toFixed(6)} units, want ${(100 / I.pxPerUnit(zoom)).toFixed(6)}`;
    }
    if (!near(view.cy - after.cy, 60 / I.pxPerUnit(zoom), 1e-9)) {
      return `zoom ${zoom}: y moved ${(view.cy - after.cy).toFixed(6)} units, want ${(60 / I.pxPerUnit(zoom)).toFixed(6)}`;
    }
  }
  return null;
};

// I11b -- pan against HARDCODED expected values. i_panUsesPxPerUnit is expressed in
// terms of I.pxPerUnit(), so a mutant that corrupts pxPerUnit is compared against
// its own corrupted value and passes. These numbers are derived by hand from
// 100px / (TILE / 2^(Z_MAX - z)) and are not read from the impl at all, which is
// what makes this invariant able to catch a pxPerUnit mutation in the pan path.
const i_panHardcoded = (I) => {
  //        zoom: px per z14 unit : expected 100px drag in z14 units
  const cases = [
    [12, 64, 1.5625],                    // 100/64
    [13, 128, 0.78125],                   // 100/128
    [14, 256, 0.390625],                  // 100/256
    [12.5, 256 * 2 ** -1.5, 100 / (256 * 2 ** -1.5)],
    [13.5, 256 * 2 ** -0.5, 100 / (256 * 2 ** -0.5)],
  ];
  for (const [zoom, ppu, wantMove] of cases) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const got = view.cx - I.panBy(view, 100, 0).cx;
    if (!near(got, wantMove, 1e-9)) {
      return `zoom ${zoom}: 100px drag moved ${got} units, want ${wantMove} (px per unit = ${ppu})`;
    }
  }
  return null;
};

// I12 -- pan, wheel and double-click all convert with the same factor.
const i_oneFactorForAllInputs = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const [mx] = ANCHORS[1];
    const STEP = 64;
    // Wheel's divisor, read straight out of its anchor algebra.
    const w = I.wheelZoom(view, mx, ANCHORS[1][1], -WHEEL_DY[1]);
    const step = (mx - view.W / 2) * (1 / I.pxPerUnit(zoom) - 1 / I.pxPerUnit(w.zoom));
    if (!near(w.cx - view.cx, step, 1e-12)) {
      return `zoom ${zoom}: wheel moved ${(w.cx - view.cx).toFixed(9)}, want ${step.toFixed(9)}`;
    }
    // Double-click's divisor is the post-zoom one.
    const d = I.dblclickZoom(view, mx, ANCHORS[1][1]);
    if (!near(view.cx - d.cx, (mx - view.W / 2) / I.pxPerUnit(d.zoom), 1e-12)) {
      return `zoom ${zoom}: dblclick divisor is not pxPerUnit(${d.zoom})`;
    }
    if (!near(view.cx - I.panBy(view, STEP, 0).cx, STEP / I.pxPerUnit(zoom), 1e-12)) {
      return `zoom ${zoom}: pan divisor disagrees with wheel/dblclick`;
    }
  }
  return null;
};

// I13 -- zoom-anchor invariance for the wheel: the map point under a fixed screen
// pixel does not move. With both scales taken at the true fractional zoom this
// is EXACT (0px), not merely small.
const i_wheelAnchorInvariant = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    for (const [mx, my] of ANCHORS) {
      const before = I.screenToUnits(mx, my, view);
      for (const dy of WHEEL_DY) {
        const next = I.wheelZoom(view, mx, my, dy);
        if (next.zoom === view.zoom) continue;           // clamped, nothing moved
        const after = I.screenToUnits(mx, my, next);
        const driftPx = Math.hypot(after[0] - before[0], after[1] - before[1]) * I.pxPerUnit(next.zoom);
        if (driftPx > 1e-9) {
          return `zoom ${zoom} -> ${next.zoom.toFixed(3)} at (${mx},${my}): anchor drifted ${driftPx.toFixed(3)}px`;
        }
      }
    }
  }
  return null;
};

// I14 -- ...including across a .5 boundary, which is where rounding each end of
// the wheel step used to make s0/s1 jump.
const i_wheelAnchorAcrossHalfSteps = (I) => {
  for (const start of [13.4, 13.5, 12.45, 12.55, 11.25]) {
    let view = { cx: CX, cy: CY, zoom: start, W, H };
    const [mx, my] = ANCHORS[1];
    const before = I.screenToUnits(mx, my, view);
    for (let i = 0; i < 2; i++) {
      view = I.wheelZoom(view, mx, my, -0.05 / 0.0022);   // +0.05 per notch
      const after = I.screenToUnits(mx, my, view);
      const driftPx = Math.hypot(after[0] - before[0], after[1] - before[1]) * I.pxPerUnit(view.zoom);
      if (driftPx > 1e-9) return `from z${start}: anchor drifted ${driftPx.toFixed(3)}px crossing the .5 boundary`;
    }
  }
  return null;
};

// I15 -- double-click zooms exactly one step (clamped at Z_MAX) and holds the
// clicked point fixed: the wheel's s0/s1 anchor algebra, not a single-scale
// conversion. When the zoom is clamped the view must not move at all, so a pin
// under the cursor stays under it.
const i_dblclickZoomsFirst = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    for (const [mx, my] of ANCHORS) {
      const next = I.dblclickZoom(view, mx, my);
      if (next.zoom !== Math.min(Z_MAX, zoom + 1)) {
        return `zoom ${zoom}: dblclick zoom is ${next.zoom}, want ${Math.min(Z_MAX, zoom + 1)}`;
      }
      // Clamped at Z_MAX: no zoom means no pan either.
      if (next.zoom === zoom && (next.cx !== view.cx || next.cy !== view.cy)) {
        return `zoom ${zoom}: zoom clamped but view still moved by (${(next.cx - view.cx).toFixed(6)}, ${(next.cy - view.cy).toFixed(6)})`;
      }
      if (next.zoom === zoom) continue;
      const s0 = I.pxPerUnit(view.zoom), s1 = I.pxPerUnit(next.zoom);
      const wantX = view.cx + (mx - view.W / 2) / s0 - (mx - view.W / 2) / s1;
      const wantY = view.cy + (my - view.H / 2) / s0 - (my - view.H / 2) / s1;
      if (!near(next.cx, wantX, 1e-12)) return `zoom ${zoom} (${mx},${my}): cx ${next.cx} != ${wantX}`;
      if (!near(next.cy, wantY, 1e-12)) return `zoom ${zoom} (${mx},${my}): cy ${next.cy} != ${wantY}`;
      // The anchor itself: the map point under the cursor must not drift.
      const before = I.screenToUnits(mx, my, view);
      const after = I.screenToUnits(mx, my, next);
      const driftPx = Math.hypot(after[0] - before[0], after[1] - before[1]) * s1;
      if (driftPx > 1e-9) return `zoom ${zoom} (${mx},${my}): anchor drifted ${driftPx}px`;
    }
  }
  return null;
};

// I16 -- Z_MIN (LOD clamp) and Z_USABLE (fit floor) are distinct, and the
// interaction will not zoom out past the fit floor.
const i_zoomLimitsDistinct = (I) => {
  if (Z_MIN !== 8) return `Z_MIN = ${Z_MIN}`;
  if (Z_USABLE !== 12) return `Z_USABLE = ${Z_USABLE}`;
  if (I.fitZoom() !== Z_USABLE) return `fitZoom() = ${I.fitZoom()}`;
  if (I.minZoomFor(W, H) !== Z_USABLE) return `minZoomFor() = ${I.minZoomFor(W, H)}`;
  let zoom = I.fitZoom();
  for (const dy of [100, 300, 1000, 1e6]) zoom = I.wheelZoom({ cx: CX, cy: CY, zoom, W, H }, 632, 312, dy).zoom;
  if (zoom !== Z_USABLE) return `wheel zoomed out past the fit floor to ${zoom}`;
  if (I.lodZoom(-3) !== Z_MIN || I.lodZoom(99) !== Z_MAX) return 'lodZoom clamping is wrong';
  for (const z of ZOOMS) {
    const lod = I.lodZoom(z);
    if (!Number.isInteger(lod) || lod < Z_MIN || lod > Z_MAX) return `lodZoom(${z}) = ${lod}`;
    if (Math.abs(z - lod) > 0.5) return `lodZoom(${z}) = ${lod} rounds further than .5`;
  }
  return null;
};

// I17 -- overlay points share the tile grid: one z14 unit is pxPerUnit on screen.
const i_overlaySharesTileGrid = (I) => {
  for (const zoom of ZOOMS) {
    const view = { cx: CX, cy: CY, zoom, W, H };
    const z = I.lodZoom(zoom), s = Z_MAX - z;
    const [tx, ty] = I.tileOrigin(z, 20, 20, view);
    const [ox, oy] = I.overlayXY({ x: (20 << s) + 1, y: 20 << s }, I.drawOverlayZoom(zoom), view);
    if (!near(ox - tx, I.pxPerUnit(zoom), 1e-6)) {
      return `zoom ${zoom}: 1 unit = ${(ox - tx).toFixed(4)}px, want ${I.pxPerUnit(zoom).toFixed(4)}px`;
    }
    if (!near(oy - ty, 0, 1e-6)) return `zoom ${zoom}: overlay drifted in y`;
    const bad = cmp2(I.screenToUnits(view.W / 2, view.H / 2, view), [view.cx, view.cy], 1e-9);
    if (bad) return `zoom ${zoom}: viewport centre does not map back: ${bad}`;
  }
  return null;
};

const INVARIANTS = [
  ['pxPerUnit has the right value at every zoom', i_pxPerUnitValues],
  ['pxPerUnit is a different unit from pxPerTile below z14', i_unitsDistinctFromTiles],
  ['adjacent tiles are exactly one drawn tile width apart', i_tilePitch],
  ['tile pitch is 256px at z12, z13 and z14', i_tilePitchIs256AtEveryZoom],
  ['tileOrigin agrees with overlayXY on the shifted z14 point', i_tileOriginMatchesOverlay],
  ['tileOrigin -> screen -> units round-trips', i_roundTrip],
  ['no background gaps between tiles in the viewport', i_noGapsInViewport],
  ['drawOverlay receives the true fractional zoom', i_overlayUsesTrueZoom],
  ['pin drawing and pin hit-test agree within 14px', i_pinDrawMatchesHitTest],
  ['the 14px pin tolerance is tighter than the LOD-zoom error', i_pinToleranceIsTight],
  ['drag-pan converts screen px with pxPerUnit', i_panUsesPxPerUnit],
  ['drag-pan moves the hardcoded distance per zoom', i_panHardcoded],
  ['pan, wheel and double-click share one conversion factor', i_oneFactorForAllInputs],
  ['wheel holds the map point under the cursor exactly', i_wheelAnchorInvariant],
  ['wheel holds the anchor across a .5 zoom boundary', i_wheelAnchorAcrossHalfSteps],
  ['double-click zooms one step and holds the clicked point', i_dblclickZoomsFirst],
  ['Z_MIN (LOD clamp) and Z_USABLE (fit floor) stay distinct', i_zoomLimitsDistinct],
  ['overlay points share the tile grid on screen', i_overlaySharesTileGrid],
];

/** Run every invariant; return [{name, failure}] for the ones that failed. */
function runInvariants(I) {
  const out = [];
  for (const [name, fn] of INVARIANTS) {
    const failure = fn(I);
    if (failure) out.push({ name, failure });
  }
  return out;
}

// ============================================================================
// ASSERTIONS
// ============================================================================
const view = (zoom, over = {}) => ({ cx: CX, cy: CY, zoom, W, H, ...over });

const ledger = [];
/** Assert a named claim about GOOD; records PASS/FAIL for the summary. */
function check(name, fn) {
  const failure = fn();
  if (failure) {
    ledger.push([name, 'FAIL', failure]);
    assert.fail(`${name}: ${failure}`);
  }
  ledger.push([name, 'PASS', '']);
}

// ---- 1. pxPerUnit ----------------------------------------------------------
test('pxPerUnit is screen px per z14 UNIT at every zoom', () => {
  check('integer zooms give TILE/2^(Z_MAX-z)', () => i_pxPerUnitValues(GOOD));
  check('z12 -> 64px, z13 -> 128px, z14 -> 256px per z14 unit', () => {
    for (const [z, px] of [[12, 64], [13, 128], [14, 256]]) {
      if (!near(GOOD.pxPerUnit(z), px)) return `z${z} = ${GOOD.pxPerUnit(z)}`;
    }
    return null;
  });
  check('fractional zooms interpolate, they do not snap', () => {
    if (!near(GOOD.pxPerUnit(12.5), 256 * 2 ** -1.5)) return `z12.5 = ${GOOD.pxPerUnit(12.5)}`;
    if (!near(GOOD.pxPerUnit(13.5), 256 * 2 ** -0.5)) return `z13.5 = ${GOOD.pxPerUnit(13.5)}`;
    if (GOOD.pxPerUnit(13.5) === GOOD.pxPerUnit(14)) return 'z13.5 collapsed onto z14';
    return null;
  });
  check('pxPerUnit is NOT pxPerTile at any LOD below z14', () => i_unitsDistinctFromTiles(GOOD));
});

// ---- 2. tile spacing -------------------------------------------------------
test('adjacent LOD tiles are spaced one drawn tile width apart', () => {
  check('pitch equals the drawImage width at every zoom', () => i_tilePitch(GOOD));
  check('pitch is 256px at z12, z13 and z14', () => i_tilePitchIs256AtEveryZoom(GOOD));
  check('tile x+1 is right of x and tile y+1 is below y', () => {
    for (const z of [12, 13, 14]) {
      const [ax, ay] = GOOD.tileOrigin(z, 40, 40, view(z));
      const [bx, by] = GOOD.tileOrigin(z, 41, 41, view(z));
      if (!(bx > ax && by > ay)) return `z${z}: ordering inverted`;
    }
    return null;
  });
  check('the historical 1024/512/256 pitches are exactly what the bug produced', () => {
    const M = MUTANTS['tileOrigin multiplies z14 units by px per TILE'];
    const pitch = (I, z) => {
      const [ax, ay] = I.tileOrigin(z, 40, 40, view(z));
      return [I.tileOrigin(z, 41, 40, view(z))[0] - ax, I.tileOrigin(z, 40, 41, view(z))[1] - ay];
    };
    for (const [z, want] of [[12, 1024], [13, 512], [14, 256]]) {
      const [dx, dy] = pitch(M, z);
      if (!near(dx, want) || !near(dy, want)) return `mutant z${z}: [${dx}, ${dy}] != ${want}`;
      const [gx, gy] = pitch(GOOD, z);
      if (!near(gx, 256) || !near(gy, 256)) return `good z${z}: [${gx}, ${gy}] != 256`;
    }
    return null;
  });
  check('the bug is a 2^(Z_MAX-z) factor: 4x at z12, 2x at z13, 1x at z14', () => {
    const M = MUTANTS['tileOrigin multiplies z14 units by px per TILE'];
    for (const z of [10, 12, 13, 14]) {
      const v = view(z);
      const goodPitch = GOOD.tileOrigin(z, 41, 40, v)[0] - GOOD.tileOrigin(z, 40, 40, v)[0];
      const badPitch = M.tileOrigin(z, 41, 40, v)[0] - M.tileOrigin(z, 40, 40, v)[0];
      if (!near(badPitch / goodPitch, 2 ** (Z_MAX - z))) return `z${z}: bad/good pitch ratio ${badPitch / goodPitch}`;
    }
    if (2 ** (Z_MAX - Z_MIN) !== 64) return `worst-case factor ${2 ** (Z_MAX - Z_MIN)} != 64`;
    return null;
  });
});

test('the tile grid leaves no background gaps in the viewport', () => {
  check('every requested row/column is covered edge to edge', () => i_noGapsInViewport(GOOD));
  check('the bug leaves measurable background, and none at z14', () => {
    const M = MUTANTS['tileOrigin multiplies z14 units by px per TILE'];
    const gapAt = (I, zoom) => {
      const v = view(zoom);
      const { zf, scale, x0, x1, y0, y1 } = I.drawWindow(v);
      const rows = new Map();
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const [px, py] = I.tileOrigin(zf, x, y, v);
          if (px >= v.W || px + scale <= 0 || py >= v.H || py + scale <= 0) continue;
          if (!rows.has(y)) rows.set(y, []);
          rows.get(y).push([px, px + scale]);
        }
      }
      let worst = 0;
      for (const iv of rows.values()) worst = Math.max(worst, gapWidth(iv, v.W));
      return worst;
    };
    for (const z of [10, 12, 13]) if (gapAt(M, z) < 1) return `mutant z${z} shows no gap, test too weak`;
    if (!near(gapAt(M, 14), 0, 1e-6)) return `mutant z14 gap ${gapAt(M, 14)}: z14 must look fine (why it hid)`;
    return null;
  });
  check('draw() window math matches the tiles it positions', () => {
    // The window is sized from `scale` (px per LOD tile) while positions come from
    // tileOrigin; they must agree or tiles are requested but never shown.
    for (const zoom of ZOOMS) {
      const v = view(zoom);
      const { zf, scale, x0, x1, y0, y1 } = GOOD.drawWindow(v);
      if (!near(scale, GOOD.drawScale(zoom, zf))) return `zoom ${zoom}: scale mismatch`;
      if (x1 < x0 || y1 < y0) return `zoom ${zoom}: inverted window`;
      const [ox] = GOOD.tileOrigin(zf, x0, y0, v);
      const [ox1] = GOOD.tileOrigin(zf, x1 + 1, y0, v);
      if (!(ox < v.W && ox1 > 0)) return `zoom ${zoom}: window does not straddle the viewport (${ox}..${ox1})`;
    }
    return null;
  });
});

// ---- 3. tileOrigin vs overlayXY -------------------------------------------
test('tileOrigin multiplies z14 units by pxPerUnit, not by pxPerTile', () => {
  check('tileOrigin == overlayXY on the shifted z14-unit point', () => i_tileOriginMatchesOverlay(GOOD));
  check('the perZ14 divisor is exactly 2^(Z_MAX-z) of the per-tile factor', () => {
    for (const zoom of ZOOMS) {
      for (const z of LOD_LEVELS) {
        const s = Z_MAX - z;
        if (!near(GOOD.pxPerTile(zoom, z) / (1 << s), GOOD.pxPerUnit(zoom), 1e-9)) return `zoom ${zoom} z${z}`;
      }
    }
    return null;
  });
  check('overlay points share the tile grid on screen', () => i_overlaySharesTileGrid(GOOD));
});

// ---- 4. round trip ---------------------------------------------------------
test('tileOrigin -> screen -> units recovers the original z14 units', () => {
  check('round trip holds at every LOD and zoom', () => i_roundTrip(GOOD));
  check('round trip holds at tile corners, not just origins', () => {
    for (const zoom of [12, 12.5, 13.5]) {
      const v = view(zoom), z = GOOD.lodZoom(zoom), s = Z_MAX - z;
      const scale = GOOD.drawScale(zoom, z);
      const [ox, oy] = GOOD.tileOrigin(z, 30, 30, v);
      for (const [dx, dy] of [[0, 0], [scale, 0], [0, scale], [scale, scale]]) {
        const [ux, uy] = GOOD.screenToUnits(ox + dx, oy + dy, v);
        if (!near(ux, (30 << s) + dx / GOOD.pxPerUnit(zoom), 1e-6)) return `zoom ${zoom} corner x`;
        if (!near(uy, (30 << s) + dy / GOOD.pxPerUnit(zoom), 1e-6)) return `zoom ${zoom} corner y`;
      }
    }
    return null;
  });
  check('screenToUnits is the exact inverse of overlayXY', () => {
    for (const zoom of ZOOMS) {
      const v = view(zoom);
      for (const pt of [{ x: 8128, y: 8131 }, { x: 8160.25, y: 8160.75 }, { x: 8200, y: 8190 }]) {
        const [px, py] = GOOD.overlayXY(pt, zoom, v);
        const [ux, uy] = GOOD.screenToUnits(px, py, v);
        if (!near(ux, pt.x, 1e-6)) return `zoom ${zoom}: x ${ux} != ${pt.x}`;
        if (!near(uy, pt.y, 1e-6)) return `zoom ${zoom}: y ${uy} != ${pt.y}`;
      }
    }
    return null;
  });
  check('the viewport centre maps back to (cx, cy)', () => {
    for (const zoom of ZOOMS) {
      const v = view(zoom);
      if (cmp2(GOOD.screenToUnits(W / 2, H / 2, v), [v.cx, v.cy], 1e-9)) return `z${zoom}`;
    }
    return null;
  });
});

// ---- 5. drawOverlay gets the fractional zoom -------------------------------
test('drawOverlay is handed the true fractional zoom, never the LOD zoom', () => {
  check('drawOverlayZoom(zoom) === zoom', () => i_overlayUsesTrueZoom(GOOD));
  check('the LOD-zoom error is bounded by sqrt(2) and vanishes at integer zoom', () => {
    for (const zoom of ZOOMS) {
      const ratio = Math.pow(2, zoom - GOOD.lodZoom(zoom));
      if (ratio > Math.SQRT2 + 1e-12) return `zoom ${zoom}: inflation ${ratio} > sqrt(2)`;
      if (Number.isInteger(zoom) && !near(ratio, 1)) return `zoom ${zoom}: inflated by ${ratio}`;
    }
    return null;
  });
  check('at the viewport centre both scales agree -- so the off-centre case matters', () => {
    const v = view(13.5), p = { x: CX, y: CY };
    if (cmp2(GOOD.overlayXY(p, 13.5, v), GOOD.overlayXY(p, 14, v), 1e-9)) {
      return 'centre point should not depend on zoom';
    }
    return null;
  });
  check('an off-centre overlay point is placed at pxPerUnit(fractional zoom)', () => {
    for (const zoom of [12.5, 13.4, 13.5, 13.6]) {
      const v = view(zoom), p = { x: 8200, y: 8190 };
      const [px, py] = GOOD.overlayXY(p, GOOD.drawOverlayZoom(zoom), v);
      const wantX = (p.x - CX) * GOOD.pxPerUnit(zoom) + W / 2;
      const wantY = (p.y - CY) * GOOD.pxPerUnit(zoom) + H / 2;
      if (!near(px, wantX, 1e-9)) return `zoom ${zoom}: x ${px} != ${wantX}`;
      if (!near(py, wantY, 1e-9)) return `zoom ${zoom}: y ${py} != ${wantY}`;
    }
    return null;
  });
  check('an on-screen overlay point survives the +-8px cull margin drawOverlay uses', () => {
    // Pick an offset that is a small constant NUMBER OF PIXELS from the centre at
    // every zoom -- 40px, comfortably inside the smallest viewport half-extent
    // (312px) -- so the point is genuinely on screen and a cull would be a
    // conversion bug rather than a point legitimately outside the map window.
    for (const zoom of ZOOMS) {
      const v = view(zoom);
      const off = 40 / GOOD.pxPerUnit(zoom);          // 40 screen px
      const [px, py] = GOOD.overlayXY({ x: CX + off, y: CY - off }, GOOD.drawOverlayZoom(zoom), v);
      if (!(px > -8 && px < v.W + 8 && py > -8 && py < v.H + 8)) {
        return `zoom ${zoom}: a point 40px from centre culled at (${px.toFixed(1)}, ${py.toFixed(1)})`;
      }
    }
    return null;
  });
});

// ---- 6. pin drawing vs hit-test --------------------------------------------
test('pin drawing and pin hit-test agree at fractional zooms', () => {
  check('a pin drawn at fractional zoom is hit-tested where it was drawn', () => i_pinDrawMatchesHitTest(GOOD));
  check('the hit tolerance is a constant 14 screen px at every zoom', () => {
    for (const zoom of ZOOMS) {
      if (!near(GOOD.hitTolerance(zoom) * GOOD.pxPerUnit(zoom), 14, 1e-9)) return `z${zoom}`;
    }
    return null;
  });
  check('the LOD-zoom error exceeds the 14px tolerance, so pins would be unclickable', () => i_pinToleranceIsTight(GOOD));
});

// ---- 7. pan ----------------------------------------------------------------
test('drag-pan converts screen px with pxPerUnit', () => {
  check('a 100px drag moves the centre 100/pxPerUnit z14 units', () => i_panUsesPxPerUnit(GOOD));
  check('a 100px drag moves 1.5625 units at z12, 0.39 at z14 (hardcoded)', () => i_panHardcoded(GOOD));
  check('pan, wheel and double-click all divide by the same pxPerUnit', () => i_oneFactorForAllInputs(GOOD));
  check('the pan bug scaled deltas by 2^-(Z_MAX-z): a quarter-size step at z12', () => {
    const M = MUTANTS['pan/wheel/dblclick divide by px per TILE'];
    for (const z of [10, 12, 13, 14]) {
      const v = view(z);
      const good = v.cx - GOOD.panBy(v, 100, 0).cx;
      const bad = v.cx - M.panBy(v, 100, 0).cx;
      if (!near(bad / good, 2 ** -(Z_MAX - z))) return `z${z}: bad/good = ${bad / good}`;
    }
    return null;
  });
});

// ---- 8. anchor invariance --------------------------------------------------
test('the map point under a fixed screen pixel is invariant across a zoom step', () => {
  check('wheel holds the cursor anchor exactly at every zoom and step', () => i_wheelAnchorInvariant(GOOD));
  check('wheel holds the anchor across a .5 boundary', () => i_wheelAnchorAcrossHalfSteps(GOOD));
  // Regression guard for the Phase 3c dblclick fix (was: 2x click-offset slide,
  // see knowledge/bugs-and-fixes.md). The handler now uses the wheel's s0/s1
  // anchor algebra, so the clicked point must not move at all, and a clamped
  // (Z_MAX) double-click must not pan the view.
  check('double-click holds the clicked point fixed (0 drift) at every zoom', () => {
    for (const zoom of ZOOMS) {
      const v = view(zoom);
      for (const [mx, my] of ANCHORS) {
        const next = GOOD.dblclickZoom(v, mx, my);
        if (next.zoom === v.zoom) continue;              // clamped: checked below
        const before = GOOD.screenToUnits(mx, my, v);
        const after = GOOD.screenToUnits(mx, my, next);
        const driftPx = Math.hypot(after[0] - before[0], after[1] - before[1]) * GOOD.pxPerUnit(next.zoom);
        if (driftPx !== 0) return `z${zoom} (${mx},${my}): drifted ${driftPx}px, want 0`;
      }
    }
    return null;
  });
  check('the s0/s1 form agrees with wheelZoom at the same +1 step', () => {
    // dblclick must be the wheel's algebra at a full +1 step -- not merely
    // "close". Only zooms at or above the fit floor are reachable by wheelZoom
    // (it clamps up to fitZoom(), so a +1 request at z8 lands on z12).
    for (const zoom of ZOOMS.filter((z) => z >= GOOD.fitZoom())) {
      const v = view(zoom);
      const [mx, my] = ANCHORS[0];
      const viaWheel = GOOD.wheelZoom(v, mx, my, -1 / 0.0022);   // the s0/s1 algebra
      const viaDbl = GOOD.dblclickZoom(v, mx, my);
      if (viaWheel.zoom !== viaDbl.zoom) return `zoom ${zoom}: wheel ${viaWheel.zoom} vs dblclick ${viaDbl.zoom}`;
      if (!near(viaDbl.cx, viaWheel.cx, 1e-12) || !near(viaDbl.cy, viaWheel.cy, 1e-12)) {
        return `zoom ${zoom}: dblclick disagrees with the wheel's anchor algebra`;
      }
    }
    return null;
  });
  check('wheel anchor invariance is exact, not merely small', () => {
    // A loose tolerance would let a subtly wrong formula pass; require 0.
    let worst = 0;
    for (const zoom of ZOOMS) {
      const v = view(zoom), [mx, my] = ANCHORS[1];
      const before = GOOD.screenToUnits(mx, my, v);
      for (const dy of WHEEL_DY) {
        const n = GOOD.wheelZoom(v, mx, my, dy);
        if (n.zoom === v.zoom) continue;
        const after = GOOD.screenToUnits(mx, my, n);
        worst = Math.max(worst, Math.hypot(after[0] - before[0], after[1] - before[1]) * GOOD.pxPerUnit(n.zoom));
      }
    }
    if (worst !== 0) return `worst wheel anchor drift ${worst}px, expected exactly 0`;
    return null;
  });
});

// ---- 9. double-click behaviour --------------------------------------------
test('double-click zooms one step and holds the clicked point', () => {
  check('the s0/s1 anchor algebra is used, and clamping pans nothing', () => i_dblclickZoomsFirst(GOOD));
  check('post-zoom scale is 2x pre-zoom for an unclamped step, less at the z14 clamp', () => {
    for (const zoom of ZOOMS) {
      const post = Math.min(Z_MAX, zoom + 1);
      const ratio = GOOD.pxPerUnit(post) / GOOD.pxPerUnit(zoom);
      const want = 2 ** (post - zoom);
      if (!near(ratio, want, 1e-9)) return `z${zoom} -> ${post}: post/pre = ${ratio}, want ${want}`;
      // Unclamped means a full doubling. A partial step is legitimate only where
      // a clamp bit: at Z_MAX (13.4 -> 14) or at Z_MIN/fit floor.
      if (post === zoom + 1 && !near(ratio, 2, 1e-9)) return `z${zoom}: unclamped but ratio ${ratio}`;
      if (post < zoom + 1 && post !== Z_MAX && post !== Z_MIN && post !== Z_USABLE) {
        return `z${zoom}: step to ${post} is partial but not at a clamp`;
      }
    }
    return null;
  });
  check('the s0/s1 algebra drifts 0; the pre-zoom mutant still drifts 3 offsets', () => {
    // Guards the FIX, not the defect: GOOD holds the anchor exactly, while the
    // historical pre-zoom-order formula (pan FIRST at the old scale, then zoom)
    // slides THREE click offsets -- kept as a mutant so the suite proves it
    // would still catch a regression to either wrong order.
    const zoom = 12, v = view(zoom), [mx, my] = ANCHORS[0];
    const offPx = Math.hypot(mx - W / 2, my - H / 2);
    const errPx = (impl, next) => {
      const before = impl.screenToUnits(mx, my, v);
      const after = impl.screenToUnits(mx, my, next);
      return Math.hypot(after[0] - before[0], after[1] - before[1]) * impl.pxPerUnit(next.zoom);
    };
    const good = errPx(GOOD, GOOD.dblclickZoom(v, mx, my));
    if (good !== 0) return `s0/s1 form drifts ${good.toFixed(1)}px, want 0`;
    const M = MUTANTS['double-click pans at the pre-zoom scale'];
    const bad = errPx(M, M.dblclickZoom(v, mx, my));
    if (!near(bad, 3 * offPx, 1e-6)) return `pre-zoom order drifts ${bad.toFixed(1)}px, want 3x offset ${(3 * offPx).toFixed(1)}px`;
    return null;
  });
  // Regression guard for the Phase 3c fix (was: Z_MAX double-click panned by the
  // full click offset even though the zoom was clamped, moving the pin out from
  // under the cursor and outside the 14px hit radius). The handler now guards
  // the pan behind "the zoom actually changed".
  check('a double-click at Z_MAX does not pan — the pin under the cursor stays clickable', () => {
    const v = view(Z_MAX);
    const [mx, my] = [300, 200];
    const next = GOOD.dblclickZoom(v, mx, my);
    if (next.zoom !== Z_MAX) return `zoom ${next.zoom}`;
    if (!near(next.cx, v.cx, 1e-12) || !near(next.cy, v.cy, 1e-12)) {
      return `panned by (${(next.cx - v.cx).toFixed(6)}, ${(next.cy - v.cy).toFixed(6)}), want (0, 0)`;
    }
    // A pin under the cursor at the moment of the click is still under it after.
    const s = GOOD.pxPerUnit(Z_MAX);
    const pin = { x: CX + (mx - W / 2) / s, y: CY + (my - H / 2) / s };
    const after = GOOD.screenToUnits(mx, my, next);
    const missPx = Math.hypot(pin.x - after[0], pin.y - after[1]) * s;
    if (missPx > GOOD.hitTolerance(Z_MAX) * s) {
      return `a pin under the cursor drifted ${missPx.toFixed(1)}px, outside the hit radius`;
    }
    return null;
  });
});

// ---- 10. zoom limits -------------------------------------------------------
test('Z_MIN (LOD clamp) and Z_USABLE (fit floor) are distinct', () => {
  check('Z_MIN=8 clamps the LOD, Z_USABLE=12 floors the interaction', () => i_zoomLimitsDistinct(GOOD));
  check('they are not interchangeable', () => {
    if (Z_MIN === Z_USABLE) return 'constants are equal';
    if (GOOD.lodZoom(4) !== 8) return 'lodZoom no longer bottoms out at Z_MIN';
    if (GOOD.fitZoom() !== 12) return 'fitZoom no longer bottoms out at Z_USABLE';
    return null;
  });
  check('the worst historical error factor at the fit floor is 4x, and 1x at z14', () => {
    if (2 ** (Z_MAX - Z_USABLE) !== 4) return 'fit-floor factor wrong';
    if (2 ** (Z_MAX - Z_MAX) !== 1) return 'z14 factor wrong';
    return null;
  });
});

// ---- 11. mutation guard ----------------------------------------------------
test('the suite fails against every known-bad formula', () => {
  check('GOOD passes all invariants', () => {
    const failures = runInvariants(GOOD);
    return failures.length
      ? `${failures.length} failed: ` + failures.map((f) => `${f.name} -- ${f.failure}`).join(' | ')
      : null;
  });
  for (const label of Object.keys(MUTANTS)) {
    check(`caught: ${label}`, () => {
      const M = MUTANTS[label];
      const failures = runInvariants(M);
      if (!failures.length) return 'mutant passed every invariant -- the suite is too weak';
      return null;
    });
  }
  check('the original tileOrigin bug is caught by the spacing and gap invariants', () => {
    const M = MUTANTS['tileOrigin multiplies z14 units by px per TILE'];
    const caught = new Set(runInvariants(M).map((f) => f.name));
    for (const must of [
      'adjacent tiles are exactly one drawn tile width apart',
      'tile pitch is 256px at z12, z13 and z14',
      'no background gaps between tiles in the viewport',
    ]) {
      if (!caught.has(must)) return `NOT caught by: ${must}`;
    }
    return null;
  });
  // Each isolated mutant must be caught by an invariant that does NOT reference
  // the mutated function, otherwise the comparison is the mutant against itself.
  const byDefect = {
    'tileOrigin multiplies z14 units by px per TILE': 'tile pitch is 256px at z12, z13 and z14',
    'pan/wheel/dblclick divide by px per TILE': 'drag-pan moves the hardcoded distance per zoom',
    'wheel rounds s0 and s1 to the LOD zoom separately': 'wheel holds the anchor across a .5 zoom boundary',
    'double-click pans at the pre-zoom scale': 'double-click zooms one step and holds the clicked point',
    'drawOverlay receives the LOD zoom': 'drawOverlay receives the true fractional zoom',
  };
  for (const [mutant, invariant] of Object.entries(byDefect)) {
    check(`isolated defect is covered: ${mutant}`, () => {
      const caught = new Set(runInvariants(MUTANTS[mutant]).map((f) => f.name));
      if (!caught.has(invariant)) return `NOT caught by "${invariant}"`;
      return null;
    });
  }
  check('the VERBATIM pre-fix viewer is caught by the hardcoded-value invariants', () => {
    const M = MUTANTS['VERBATIM out/viewer/index.html at 0b3064b~1 (pre-fix)'];
    const caught = new Set(runInvariants(M).map((f) => f.name));
    // Deliberately only invariants whose expected values are NOT derived from the
    // impl. The pre-fix wheel rounding is masked in the anchor metrics because
    // screenToUnits is itself lod-rounded there, so the pan and the measurement
    // share the error and cancel -- the isolated mutant above covers that defect.
    for (const invariant of [
      'pxPerUnit has the right value at every zoom',
      'tile pitch is 256px at z12, z13 and z14',
      'no background gaps between tiles in the viewport',
      'drag-pan moves the hardcoded distance per zoom',
      'drawOverlay receives the true fractional zoom',
      'pin drawing and pin hit-test agree within 14px',
      'double-click zooms one step and holds the clicked point',
    ]) {
      if (!caught.has(invariant)) return `NOT caught by "${invariant}"`;
    }
    return null;
  });
  check('the original tileOrigin bug is indistinguishable from GOOD at z14', () => {
    // Confirms why it shipped: factor 2^(Z_MAX-14) == 1, every symptom vanishes.
    const M = MUTANTS['tileOrigin multiplies z14 units by px per TILE'];
    const v = view(14);
    const bad = cmp2(M.tileOrigin(14, 40, 40, v), GOOD.tileOrigin(14, 40, 40, v), 1e-9);
    if (bad) return `mutant differs at z14: ${bad}`;
    const [ax] = GOOD.tileOrigin(14, 40, 40, v);
    if (!near(M.tileOrigin(14, 41, 40, v)[0] - M.tileOrigin(14, 40, 40, v)[0], 256, 1e-6)) {
      return 'mutant z14 pitch should also be 256px';
    }
    if (ax !== M.tileOrigin(14, 40, 40, v)[0]) return 'z14 origin should match exactly';
    return null;
  });
});

// ---- 12. the build-side projection ------------------------------------------
// src/lib/overlay.mjs produces the payload whose constants this suite pins. Its
// lngLatToTile used no lat clamp: |lat| = 90 drove 1/cos(r) astray and y came
// out +Infinity (JSON.stringify -> null in the payload) or a wild out-of-range
// value. The clamp inside lngLatToTile is what these asserts pin.
test('lngLatToTile stays finite at the poles', () => {
  check('lat +90 yields finite x and y', () => {
    const t = lngLatToTile(0, 90, 14);
    return Number.isFinite(t.x) && Number.isFinite(t.y) ? null : `x = ${t.x}, y = ${t.y}`;
  });
  check('lat -90 yields finite x and y', () => {
    const t = lngLatToTile(0, -90, 14);
    return Number.isFinite(t.x) && Number.isFinite(t.y) ? null : `x = ${t.x}, y = ${t.y}`;
  });
});

// ============================================================================
// DRIFT GUARD
// Everything above tests a MIRROR of the viewer. A mirror can silently rot: edit
// index.html, forget the mirror, and the suite keeps passing on a formula the
// viewer no longer uses. That is the same class of failure as the original bug --
// tests that cannot see the thing they are protecting -- so the mirror is checked
// against the real source.
//
// This is the only place the suite reads files: out/viewer/index.html (its
// formulas AND its payload wiring, via SYNC_MAP) and the per-map overlay payload
// the viewer loads (the constant VALUES that wiring installs). Both checks are
// deliberately structural -- is the expected expression present -- rather than an
// eval: no code from the viewer is executed, so this cannot do anything the
// viewer does not.
// ============================================================================
// Both artifacts resolve through the archive root (lib/paths.mjs) -- the same
// resolver the pipeline writes them with. Repo-relative URL literals went
// blind when settings.json's dataDir relocated the out/ tree (2026-11-08):
// the tests ENOENT'd on a repo out/ that no longer holds the viewer.
const VIEWER_PATH = outPath('viewer', 'index.html');
// The payload the viewer actually loads (script-src path at index.html L627):
// the file:// primary source. overlay.json beside it is the fetch fallback.
const PAYLOAD_PATH = outPath('viewer', 'maps', 'hollow-knight', 'hallownest', 'overlay.js');
const SYNC_MAP = [
  // [what the test relies on, the expression that must exist in index.html]
  // Phase 3a (data-driven viewer): index.html carries NO per-map literals any
  // more -- applyOverlay() (L575-588) installs the constants from the overlay
  // payload -- so this list verifies the WIRING, and the constants test below
  // verifies the payload's actual values.
  ['BASE comes from payload.base', /BASE = d\.base;/],
  ['RECT comes from payload.rect', /RECT = d\.rect;/],
  ['Z_MIN comes from payload.zoomMin', /Z_MIN = d\.zoomMin;/],
  ['Z_MAX comes from payload.zoomMax', /Z_MAX = d\.zoomMax;/],
  ['Z_USABLE comes from payload.zUsable', /Z_USABLE = d\.zUsable;/],
  ['TILE defaults to the 256 platform constant', /TILE = d\.tileSize \?\? 256;/],
  ['the constants are zeroed until the payload lands', /let Z_MIN = 0, Z_MAX = 0, TILE = 0;/],
  ['initView/draw are gated on the payload (ready)', /if \(!ready\) return;/],
  ['the viewer loads the per-map overlay.js payload', /s\.src = `maps\/\$\{mapKey\}\/overlay\.js`;/],
  ['minZoomFor returns Z_USABLE', /function minZoomFor\(\s*W_, H_\s*\)\s*{\s*return Z_USABLE;\s*}/],
  ['fitZoom = max(Z_MIN, minZoomFor(W,H))', /function fitZoom\(\)\s*{\s*return Math\.max\(Z_MIN, minZoomFor\(W, H\)\);\s*}/],
  ['pxPerUnit = TILE * 2^(zoom - Z_MAX)', /function pxPerUnit\(\)\s*{\s*return TILE \* Math\.pow\(2, zoom - Z_MAX\);\s*}/],
  ['pxPerTile = TILE * 2^(zoom - z)', /function pxPerTile\(z\)\s*{\s*return TILE \* Math\.pow\(2, zoom - z\);\s*}/],
  ['tileOrigin shifts x,y into z14 units', /const wx = x << s, wy = y << s;/],
  ['tileOrigin divides the per-tile factor by 2^(Z_MAX - z)', /const perZ14 = perTile \/ \(1 << s\);/],
  ['lodZoom rounds and clamps the zoom', /const z = Math\.max\(Z_MIN, Math\.min\(Z_MAX, Math\.round\(zoom\)\)\);/],
  ['draw() scale = TILE * 2^(zoom - zf)', /const scale = TILE \* Math\.pow\(2, zoom - zf\);/],
  ['drawOverlay is called with zoom, not zf', /drawOverlay\(zoom, scale\);/],
  ['overlayXY uses TILE * 2^(zoom - Z_MAX)', /const s = TILE \* Math\.pow\(2, zoom - Z_MAX\);/],
  ['drawImage draws scale+1 px wide', /ctx\.drawImage\(img, px, py, scale \+ 1, scale \+ 1\);/],
  ['pan divides by pxPerUnit()', /const s = pxPerUnit\(\);\s*\/\/ px -> z14 units\s*cx -= \(e\.clientX - lastX\) \/ s;/],
  ['wheel takes BOTH scales from pxPerUnit()', /const s0 = pxPerUnit\(\);[\s\S]*?const s1 = pxPerUnit\(\);/],
  ['dblclick uses anchor-preserving s0/s1 algebra', /const newZoom = Math\.min\(Z_UI_MAX, zoom \+ 1\);\s*if \(newZoom !== zoom\) \{[\s\S]*?cx \+= \(e\.clientX - W \/ 2\) \/ s0 - \(e\.clientX - W \/ 2\) \/ s1;/],
  ['UI zoom clamps to the page-declared top (maxNativeZoom)', /Z_UI_MAX = d\.zoomUiMax \?\? d\.zoomMax;/],
  ['pinAt projects tile units to screen px with TILE * 2^(zoom - Z_MAX)', /function pinAt\(clientX, clientY\)\s*\{[\s\S]*?const s = TILE \* Math\.pow\(2, zoom - Z_MAX\);[\s\S]*?const sx = \(p\.x - cx\) \* s \+ W \/ 2;/],
  ['the pin hit area matches the drawn sprite rect with a 4 px pad', /clientX >= sx - frame\.w \/ 2 - pad && clientX <= sx \+ frame\.w \/ 2 \+ pad/],
  ['dot-fallback pins keep a constant 14 screen px circle', /Math\.hypot\(sx - clientX, sy - clientY\) <= 14;/],
  ['category-hidden pins are not clickable', /if \(hiddenCats\.has\(p\.cat\)\) continue;/],
];

test('the mirrored formulas still match out/viewer/index.html', async () => {
  const src = await readFile(VIEWER_PATH, 'utf8');
  const lines = src.split('\n');
  const missing = [];
  for (const [label, re] of SYNC_MAP) {
    if (!re.test(src)) {
      // Report where the closest thing lives, to make a drift failure actionable.
      const key = label.split(/[=(]/)[0].trim().toLowerCase();
      const hint = lines.findIndex((l) => l.toLowerCase().includes(key.slice(0, 8)));
      missing.push(`${label}${hint >= 0 ? ` (nearest match at L${hint + 1})` : ''}`);
    }
  }
  if (missing.length) {
    ledger.push(['viewer source matches the mirrored formulas', 'FAIL', missing.join('; ')]);
    assert.fail(
      'out/viewer/index.html no longer matches this mirror -- update the mirrored ' +
      'formulas AND these tests together:\n         ' + missing.join('\n         '),
    );
  }
  ledger.push([`viewer source matches the mirrored formulas (${SYNC_MAP.length} expressions)`, 'PASS', '']);
});

// The constant VALUES moved out of index.html into the overlay payload (Phase
// 3a): applyOverlay() assigns Z_MIN/Z_MAX/Z_USABLE/TILE from d.zoomMin /
// d.zoomMax / d.zUsable / (d.tileSize ?? 256). So the numbers this suite
// hardcodes are checked against the payload the viewer actually loads -- the
// file:// primary source, maps/<game>/<map>/overlay.js -- while SYNC_MAP above
// checks that index.html reads the payload rather than any literal.
test('the overlay payload carries the constants this suite hardcodes', async () => {
  const raw = await readFile(PAYLOAD_PATH, 'utf8');
  // overlay.js is `window.__OVERLAY__ = {...};` (the file:// path).
  const d = JSON.parse(
    raw.replace(/^\s*window\.__OVERLAY__\s*=\s*/, '').replace(/;\s*$/, ''),
  );
  const failures = [];
  const want = (label, got, w) => {
    if (got !== w) failures.push(`${label}: payload has ${got}, suite has ${w}`);
  };
  want('zoomMin', d.zoomMin, Z_MIN);
  want('zoomMax', d.zoomMax, Z_MAX);
  want('zUsable', d.zUsable, Z_USABLE);
  want('tileSize (payload default 256)', d.tileSize ?? 256, TILE);
  // CX/CY at the top of the suite are derived from exactly this rect.
  if (!d.rect) {
    failures.push('rect: payload has none');
  } else {
    want('rect.minX', d.rect.minX, 8142);
    want('rect.maxX', d.rect.maxX, 8178);
    want('rect.minY', d.rect.minY, 8147);
    want('rect.maxY', d.rect.maxY, 8171);
    if ((d.rect.minX + d.rect.maxX + 1) / 2 !== CX) failures.push(`rect centre x != CX ${CX}`);
    if ((d.rect.minY + d.rect.maxY + 1) / 2 !== CY) failures.push(`rect centre y != CY ${CY}`);
  }
  const name = 'TILE / Z_MIN / Z_MAX / Z_USABLE match the overlay payload';
  if (failures.length) {
    ledger.push([name, 'FAIL', failures.join('; ')]);
    assert.fail('constants drifted: ' + failures.join('; '));
  }
  ledger.push([name, 'PASS', '']);
});

// ============================================================================
// Summary
// ============================================================================
test('PASS/FAIL summary', () => {
  const failed = ledger.filter(([, r]) => r === 'FAIL').length;
  const lines = [
    '',
    '='.repeat(74),
    '  COORDINATE CONVERSION REGRESSION SUMMARY',
    `  mirrors the data-driven out/viewer/index.html -- ${INVARIANTS.length} invariants x ${Object.keys(MUTANTS).length} mutants`,
    '='.repeat(74),
    ...ledger.map(([n, r, f]) => `  [${r}] ${n}${f ? `\n         ${f}` : ''}`),
    '-'.repeat(74),
    `  ${ledger.length - failed} passed, ${failed} failed  |  ${Object.keys(MUTANTS).length} mutants, all caught`,
    `  RESULT: ${failed === 0 ? 'PASS' : 'FAIL'}`,
    '='.repeat(74),
    '',
  ];
  process.stdout.write(lines.join('\n') + '\n');
  assert.equal(failed, 0, `${failed} of ${ledger.length} checks failed`);
});