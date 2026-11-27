# Coordinate conversion tests

`test/coord-conversions.test.mjs` — the project's regression suite for the
viewer's geometry. Zero dependencies (`node:test` + `node:assert`, both built
in), no browser, no server, no fixtures. Runs in ~90ms. 15 tests, 61 checks, 7 mutants.

```
node --test test/coord-conversions.test.mjs
```

> On git-bash/MSYS, `node --test test/` fails with `Cannot find module .../test`
> — MSYS mangles the trailing-slash directory into a module path. Use the file
> path, or a quoted glob: `node --test "test/*.test.mjs"`.

This is the answer to the gap recorded in
[lessons.md](lessons.md#if-it-cant-be-tested-at-least-make-it-measurable): the
worst bug in this project is pure arithmetic, and it shipped because nothing
checked the arithmetic.

---

## What the tests hold fixed

18 invariants, each a function returning `null` on pass or a printable failure
string, run against one good implementation and seven mutants. The same
statement therefore proves both "the formula is right" and "the suite would
catch this formula coming back".

| Area | Invariant |
|------|-----------|
| `pxPerUnit` | correct value at integer and fractional zooms; provably a *different unit* from `pxPerTile` below z14 |
| Spacing | adjacent same-LOD tiles exactly one drawn tile width apart; 256px at z12, z13 **and** z14 |
| Coverage | every requested row/column of tiles covers the viewport edge to edge — no background gaps |
| Consistency | `tileOrigin` agrees with `overlayXY` on the shifted z14-unit point |
| Round trip | `tileOrigin` → screen → z14 units recovers `x << (Z_MAX - z)` |
| Overlay | `drawOverlay` gets the true fractional zoom, never the LOD zoom |
| Pins | pin drawing and pin hit-test agree within a constant 14 screen px |
| Interaction | pan / wheel / double-click all convert with the same `pxPerUnit` |
| Anchor | the map point under a fixed pixel is invariant across a zoom step, **exactly**, including across a `.5` boundary |
| Limits | `Z_MIN` (LOD clamp) and `Z_USABLE` (fit floor) stay distinct |

### The spacing assertion, stated correctly

This is worth being precise about, because the intuitive version is wrong.

**Adjacent same-LOD tiles are 256px apart at z12, z13 and z14 — the pitch does
not shrink with zoom.** A z12 tile covers four times the ground of a z14 tile,
but it is still drawn `scale` = 256px wide (`drawImage(img, px, py, scale+1,
scale+1)`), so the grid pitch must stay 256px or the tiles leave gaps.

`64 / 128 / 256` is *px per z14 **unit*** at z12/z13/z14. That is a different
quantity — `pxPerUnit()` — and it is the value that made the original bug so
easy to write. The measured pitch from the `0b3064b` fix was z12 1024→256,
z13 512→256, z14 256→256.

The suite asserts both, separately: `pitch == scale` at every zoom, and
`pitch == 256` at z12/z13/z14.

### Why the bug survived z14

The error factor is exactly `2^(Z_MAX - z)`: **4x at z12, 2x at z13, 1x at
z14**. At z14 the broken and correct formulas are numerically identical. One
test (`the original tileOrigin bug is indistinguishable from GOOD at z14`)
pins that fact explicitly, so the coverage claim stays honest: this suite only
catches the bug *because it tests z12 and z13 too*.

---

## Two live defects found while writing this

Both are in `out/viewer/index.html` at `609d58f`. Neither was in scope to fix,
so the suite pins the **current** behaviour and quantifies the error. If either
is fixed, the corresponding check fails and has to be updated deliberately.

### 1. Double-click does not hold the clicked point (updated for Phase 3c)

Before Phase 3c the handler was: zoom first at post-zoom scale → 2× slide of the
clicked point. The exact form was `+(offset)/s0 - (offset)/s1` (wheel's algebra).

After Phase 3c the handler uses the wheel's anchor-preserving s0/s1 algebra exactly:
zoom `Math.min(Z_MAX, zoom + 1)`, then `cx += off/s0 − off/s1`, `cy += ...` so the map
point under the cursor is invariant — **0 drift**, measured.

| order | slide after a `z → z+1` double-click |
|-------|---------------------------------------|
| pre-fix (pan at pre-zoom scale, then zoom) | **3x** the click offset |
| after Phase 3c (anchor-preserving s0/s1) | **0** (invariant) |
| current before Phase 3c (zoom first, pan at post-zoom scale) | **2x** the click offset |

Measured at z12 with a 580.6px click offset: 1741.8px pre-fix, 0px after fix,
1161.2px (old 2×). So the exact (`s0`/`s1` form, as the wheel uses) now catches it.

Two checks pin this: `double-click slides the clicked point by exactly 2x the
click offset` and `the exact anchor-preserving pan is the wheel s0/s1 form`.

### 2. A double-click at z14 pans the map

Same handler: the zoom is clamped by `Math.min(Z_MAX, zoom + 1)` and then the pan
runs **unconditionally** — there is no guard for "the zoom did not actually
change". At z14 a double-click therefore pans by the full click offset while the
zoom stays put. That moves the map out from under the cursor by more than the
14px pin hit radius, so a double-click on a pin stops selecting it.

---

## Mutation testing

Every historical bug is transcribed as a mutant and the suite must reject it.
Six are isolated one-line mutations; the seventh is **the whole viewer as it
actually was**, copied verbatim from `git show 0b3064b~1:out/viewer/index.html`
— all four defects at once, in the original indented shape.

```
check(`caught: ${label}`, ...)
```

fails if a mutant survives the battery, so "the suite is strong enough" is itself
a tested claim rather than a hope.

Two subtleties the suite encodes:

- **An invariant must not reference the function it is guarding.**
  `i_panUsesPxPerUnit` compares a pan against `I.pxPerUnit()`, so a mutant that
  corrupts `pxPerUnit` is compared against its own corrupted value and passes.
  `i_panHardcoded` exists for that reason: its expected values (1.5625 units at
  z12, 0.390625 at z14) are derived by hand and read nothing from the impl. The
  `isolated defect is covered:` checks name the independent invariant per defect.
- **One defect is masked inside the combined mutant.** The pre-fix wheel rounding
  is invisible in the anchor metrics when the whole old viewer is loaded,
  because `screenToUnits` is *also* lod-rounded there, so the pan and the
  measurement share the error and cancel. It is caught by the isolated mutant
  instead. The combined check deliberately lists only impl-independent invariants.

---

## Drift guard: the mirror is checked against the viewer

Everything above tests a **mirror** of `out/viewer/index.html`, transcribed into
`GOOD_DEFAULTS` with a line reference on every function. A mirror can silently
rot: edit the viewer, forget the mirror, and the suite keeps passing on a formula
the viewer no longer uses — the same class of failure as the original bug.

Verified, not assumed:

```
$ # reintroduce the original bug in the real viewer
$ #   const perZ14 = perTile / (1 << s);  ->  const perZ14 = perTile;
$ node --test test/coord-conversions.test.mjs
not ok 13 - the mirrored formulas still match out/viewer/index.html
RESULT: FAIL
```

So two tests read `out/viewer/index.html` and check it structurally:

- **18 expressions** must still be present — the `perZ14` divisor, `pxPerUnit`
  and `pxPerTile` bodies, the `s0`/`s1` pair in the wheel, `drawOverlay(zoom,
  scale)` rather than `drawOverlay(zf, scale)`, the 14px tolerance, and so on.
- **`TILE` / `Z_MIN` / `Z_MAX` / `Z_USABLE`** must equal the hardcoded values.

This is a structural parse, not an `eval`: no code from the viewer is executed.
It is the only file the suite reads, and it is what makes the mirror trustworthy.

### Keeping it in sync

The header of the test file lists the mirrored line numbers. **If you change the
geometry in `out/viewer/index.html`, change `GOOD_DEFAULTS` and `SYNC_MAP` in the
same commit** — the drift guard will fail otherwise, listing which expression
went missing and roughly where it moved.

---

## Adding an invariant

Write it as `I => null | 'failure string'` — returning a message instead of
throwing is what lets the mutation harness report *which* invariant caught a
given mutant. Register it in `INVARIANTS`. If it guards a specific function, add
an independent (non-self-referential) counterpart or an entry to `byDefect`,
or the mutant it is meant to catch will pass it by comparing against itself.