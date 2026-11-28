// Tests for lib/guide-utils.mjs: take-value parsing, the guides refresh
// diff, and pin-cluster bucketing.
//
//   Run:  node --test test/guide-utils.test.mjs
//
// Deps: none. Fixtures are the measured GTA 6 shapes ("$5,000 - $15,000"
// ranges, locationId-keyed rows, z14 tile-unit points).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { takeValueMax, rowTakeValue, diffGuides, clusterPins } from '../src/lib/guide-utils.mjs';

test('takeValueMax: the top end of a range, comma-tolerant; junk -> null', () => {
  assert.equal(takeValueMax('$5,000 - $15,000'), 15000);
  assert.equal(takeValueMax('$205,000'), 205000);
  assert.equal(takeValueMax('5,000 - 15,000'), 15000);
  assert.equal(takeValueMax(''), null);
  assert.equal(takeValueMax('Varies'), null);
  assert.equal(takeValueMax(null), null);
});

test('rowTakeValue: reads the Take Value label only', () => {
  const info = [
    { label: 'Features', values: ['ATM'] },
    { label: 'Security', values: ['Medium'] },
    { label: 'Take Value', values: ['$65,000 - $110,000'] },
  ];
  assert.equal(rowTakeValue(info), 110000);
  assert.equal(rowTakeValue([{ label: 'Security', values: ['High'] }]), null);
  assert.equal(rowTakeValue(null), null);
});

test('diffGuides: added, removed and changed rows, keyed by locationId', () => {
  const old = [
    { slug: 'banks', rows: [
      { title: 'Downtown Bank', locationId: 1 },
      { title: 'Old Name Bank', locationId: 2 },
      { title: 'Gone Bank', locationId: 3 },
    ] },
    { slug: 'atms', rows: [{ title: 'ATM', locationId: 4 }] },
  ];
  const fresh = [
    { slug: 'banks', rows: [
      { title: 'Downtown Bank', locationId: 1 },
      { title: 'New Name Bank', locationId: 2 }, // renamed -> changed
      { title: 'Added Bank', locationId: 5 },    // added
      { title: 'Untracked Bank', locationId: null },
    ] },
    // atms guide REMOVED entirely
    { slug: 'races', rows: [{ title: 'Race', locationId: 6 }] }, // new guide
  ];
  const d = diffGuides(old, fresh);
  assert.deepEqual(d.added.map((r) => `${r.slug}:${r.locationId}`).sort(),
    ['banks:5', 'banks:null', 'races:6']);
  assert.deepEqual(d.removed.map((r) => `${r.locationId}`).sort(), ['3', '4']);
  assert.deepEqual(d.changed, [{ slug: 'banks', title: 'New Name Bank', locationId: 2 }]);
});

test('clusterPins: buckets a screen grid, averages positions, counts found', () => {
  const proj = (p) => [p.x, p.y];
  const pts = [
    { x: 10, y: 10, id: 1 },
    { x: 20, y: 20, id: 2 },
    { x: 30, y: 30, id: 3 }, // same cell as 10,10/20,20 (cell 36)
    { x: 400, y: 400, id: 4 },
  ];
  const bubbles = clusterPins(pts, proj, { cell: 36, isFound: (p) => p.id === 2 });
  assert.equal(bubbles.length, 2);
  const big = bubbles.find((b) => b.count === 3);
  assert.ok(big);
  assert.equal(big.found, 1);
  assert.equal(big.px, 20);
  const lone = bubbles.find((b) => b.count === 1);
  assert.equal(lone.px, 400);
});
