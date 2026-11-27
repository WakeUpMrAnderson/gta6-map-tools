// Tests for lib/extent.mjs: the trim-before-fetch planning helpers.
//
//   Run:  node --test test/extent.test.mjs
//
// Deps: none. These pin the decisions that keep the void-aware sweep safe:
// the void md5 must dominate its sample (else no shrink), probe points must
// spread and deduplicate, and rect unions grow monotonically.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expansionWithinCap, voidCandidate, samplePoints, unionRect, outsideRect, pinCandidateRect, countPointsOutside, pinLatLngs } from '../src/lib/extent.mjs';

const VOID = 'void-md5';

test('voidCandidate: a dominating hash wins; a heterogeneous sample refuses', () => {
  // 19 void + 6 content: 76% >= 60% -> the void candidate.
  assert.equal(voidCandidate([VOID, 'a', 'b', VOID, VOID, 'c', VOID, VOID, VOID, 'd']), VOID);
  assert.equal(voidCandidate(Array(19).fill(VOID).concat(['a', 'b', 'c', 'd', 'e', 'f'])), VOID);
  // 50/50 split: no dominance -> null (full sweep, the safe answer).
  assert.equal(voidCandidate([VOID, VOID, 'a', 'b']), null);
  assert.equal(voidCandidate(['a', 'b', 'c', VOID]), null);
  assert.equal(voidCandidate([]), null);
  // null entries (403s) do not count toward the dominance denominator.
  assert.equal(voidCandidate([VOID, VOID, VOID, null, null, 'a']), VOID);
});

test('samplePoints: spreads a deterministic grid, deduplicates, honours the count', () => {
  const r = { minX: 100, maxX: 227, minY: 500, maxY: 627 };
  const pts = samplePoints(r, 24);
  assert.equal(pts.length, 24);
  assert.equal(new Set(pts.map((p) => p.join(','))).size, 24);
  for (const [x, y] of pts) {
    assert.ok(x >= r.minX && x <= r.maxX, 'x inside');
    assert.ok(y >= r.minY && y <= r.maxY, 'y inside');
  }
  // tiny rect: points collapse but never below 4, all inside
  const tiny = samplePoints({ minX: 5, maxX: 6, minY: 9, maxY: 10 }, 24);
  assert.ok(tiny.length >= 4);
  assert.ok(tiny.every(([x, y]) => x >= 5 && x <= 6 && y >= 9 && y <= 10));
});

test('unionRect: grows monotonically; null-safe on both sides', () => {
  assert.deepEqual(unionRect({ minX: 0, maxX: 9, minY: 0, maxY: 9 }, { minX: 3, maxX: 12, minY: -2, maxY: 4 }),
    { minX: 0, maxX: 12, minY: -2, maxY: 9 });
  assert.deepEqual(unionRect(null, { minX: 1, maxX: 2, minY: 3, maxY: 4 }), { minX: 1, maxX: 2, minY: 3, maxY: 4 });
  assert.deepEqual(unionRect({ minX: 1, maxX: 2, minY: 3, maxY: 4 }, null), { minX: 1, maxX: 2, minY: 3, maxY: 4 });
  assert.equal(unionRect(null, null), null);
});

test('outsideRect: border counts as inside (the leak ring probes one past it)', () => {
  const r = { minX: 10, maxX: 20, minY: 10, maxY: 20 };
  assert.equal(outsideRect(r, { x: 10, y: 15 }), false);
  assert.equal(outsideRect(r, { x: 20, y: 20 }), false);
  assert.equal(outsideRect(r, { x: 21, y: 15 }), true);
  assert.equal(outsideRect(r, { x: 9, y: 15 }), true);
});

// The pin-driven extent expansion (2026-11-17, the Hyrule void-band miss):
// measure.mjs extends the walked rect to the pin bbox before its interior
// sweep, and extend-rect.mjs uses the same candidate formula. The east/south
// bounds keep extend-rect's shipped math (max(rectEdge + 1, maxPin) - 1 + pad)
// VERBATIM -- pinned here against the measured Hyrule numbers so the quirk
// cannot drift between the two callers.
test('pinCandidateRect: parity with extend-rect on the measured Hyrule numbers', () => {
  const rect = { minX: 65210, maxX: 65346, minY: 65094, maxY: 65444 };
  const pins = [{ x: 65405, y: 65252 }, { x: 65163, y: 65116 }]; // the outside-pin bbox extremes
  const cand = pinCandidateRect(rect, pins, 2);
  // literal extend-rect formula, pre-extraction
  const literal = {
    minX: Math.min(rect.minX, ...pins.map((p) => p.x)) - 2,
    maxX: Math.max(rect.maxX + 1, ...pins.map((p) => p.x)) - 1 + 2,
    minY: Math.min(rect.minY, ...pins.map((p) => p.y)) - 2,
    maxY: Math.max(rect.maxY + 1, ...pins.map((p) => p.y)) - 1 + 2,
  };
  assert.deepEqual(cand, literal);
  assert.equal(cand.maxX, 65406); // the dry-run's east edge, measured 2026-11-16
  assert.equal(cand.minX, 65161);
});

test('pinCandidateRect: pins inside still grow by the pad; no pins returns rect', () => {
  const rect = { minX: 100, maxX: 200, minY: 100, maxY: 200 };
  const cand = pinCandidateRect(rect, [{ x: 150, y: 150 }], 2);
  // pins inside: east = max(rect.maxX + 1, pin) - 1 + pad = 200 + 2 -- the pad hangs
  // off the exclusive rect bound, the formula's shipped behavior
  assert.deepEqual(cand, { minX: 98, maxX: 202, minY: 98, maxY: 202 });
  assert.deepEqual(pinCandidateRect(rect, [], 2), rect);
});

test('countPointsOutside: floats in the rect zoom space', () => {
  const rect = { minX: 10, maxX: 20, minY: 10, maxY: 20 };
  const pts = [
    { x: 15, y: 15 },   // inside
    { x: 9.5, y: 15 },  // west
    { x: 20.5, y: 15 }, // east
    { x: 15, y: 20.5 }, // south
    { x: 15, y: 9.5 },  // north
    { x: 20, y: 20 },   // on the border counts as inside
  ];
  assert.equal(countPointsOutside(pts, rect), 4);
  assert.equal(countPointsOutside([], rect), 0);
});

test('expansionWithinCap: the measured Hyrule reach passes, a bogus far pin fails', () => {
  const rect = { minX: 65210, maxX: 65346, minY: 65094, maxY: 65444 };
  // Hyrule's real pin-driven candidate (2026-11-17): 59 east, 47 west of the walked rect.
  const hyrule = { minX: 65161, maxX: 65406, minY: 65092, maxY: 65446 };
  assert.equal(expansionWithinCap(rect, hyrule, 160), true);

  // A site pin near the world origin balloons the candidate by thousands of
  // tiles -- exactly the case that must defer to the hub's soft-failing
  // auto-extension instead of hours of sweep.
  const bogus = { minX: 65161, maxX: 65406, minY: 2, maxY: 65446 };
  assert.equal(expansionWithinCap(rect, bogus, 160), false);

  // The cap boundary itself counts as within.
  const edge = { minX: rect.minX - 160, maxX: rect.maxX, minY: rect.minY, maxY: rect.maxY };
  assert.equal(expansionWithinCap(rect, edge, 160), true);
});

test('pinLatLngs: grand-theft-auto-6 serves lat/lng as strings -- coerce, then range-check', () => {
  // The measured GTA 6 shape (map 1100, 2026-11-28): quoted coordinates.
  const gta6 = [
    { id: 1089807, latitude: '0.63222028962127', longitude: '-0.56001482423258' },
    { latitude: '0.63434062332707', longitude: '-0.56025101350679' },
  ];
  const pins = pinLatLngs(gta6);
  assert.equal(pins.length, 2);
  assert.equal(pins[0].longitude, -0.56001482423258);
  assert.equal(pins[0].latitude, 0.63222028962127);
  // Numbers still work (every older map).
  assert.deepEqual(pinLatLngs([{ latitude: 1.5, longitude: -2.5 }]), [{ latitude: 1.5, longitude: -2.5 }]);
  // Junk, nulls and missing fields drop instead of poisoning the extent.
  assert.deepEqual(pinLatLngs([{ latitude: 'abc', longitude: '1' }]), []);
  assert.deepEqual(pinLatLngs([{ latitude: null, longitude: 2 }]), []);
  assert.deepEqual(pinLatLngs([undefined, null, {}]), []);
  assert.deepEqual(pinLatLngs(null), []);
});
