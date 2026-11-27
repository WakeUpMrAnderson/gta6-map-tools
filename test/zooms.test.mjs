// The served-zoom-ladder planner (src/lib/zooms.mjs), pinned offline with
// injected probes -- no network. The scenarios are the page shapes the CDN
// can present: the observed castlevania two-field page (max_zoom 15 declared
// over a tiles_max_zoom 14 pyramid), the normal single-field page, a hint
// ABOVE the declared max, bounds extending the declared range, a raised
// served bottom, and a mid-pyramid hole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quickSeedProbe, ringTiles, servedZoomRange, zoomCandidates } from '../src/lib/zooms.mjs';

// A probe driven by a set of "z/x/y" strings: true = the CDN serves the tile.
const prober = (served) => async (z, x, y) => served.has(`${z}/${x}/${y}`);

test('zoomCandidates: the castlevania page shape -- hint first, declared max second', () => {
  const c = zoomCandidates({
    min_zoom: 8, max_zoom: 15, tiles_max_zoom: 14,
    bounds: { 8: {}, 14: {} },
  });
  assert.deepEqual(c.top, [14, 15]); // tiles_max_zoom probed first, then max_zoom
  assert.equal(c.bottom, 8);
});

test('zoomCandidates: the normal single-field page is unchanged', () => {
  const c = zoomCandidates({ min_zoom: 8, max_zoom: 15 });
  assert.deepEqual(c.top, [15]);
  assert.equal(c.bottom, 8);
});

test('zoomCandidates: a hint above the declared max is probed too (the CDN decides)', () => {
  const c = zoomCandidates({ min_zoom: 8, max_zoom: 15, tiles_max_zoom: 16 });
  assert.deepEqual(c.top, [16, 15]);
  assert.equal(c.bottom, 8);
});

test('zoomCandidates: bounds keys extend both ends of the declared range', () => {
  const c = zoomCandidates({
    min_zoom: 8, max_zoom: 15,
    bounds: { 6: {}, 9: {}, 14: {} },
  });
  assert.deepEqual(c.top, [15, 14]); // no hint: candidates descending
  assert.equal(c.bottom, 6);
});

test('zoomCandidates: nothing finite yields an empty candidate list', () => {
  const c = zoomCandidates({});
  assert.deepEqual(c.top, []);
  assert.equal(c.bottom, null);
});

test('ringTiles: shell d=1 is the 8 neighbors, d=2 adds 16, the center never appears', () => {
  const d1 = ringTiles(10, 10, 1);
  assert.equal(d1.length, 8);
  assert.ok(!d1.some(([x, y]) => x === 10 && y === 10));
  const d2 = ringTiles(10, 10, 2);
  assert.equal(d2.length, 16);
  assert.ok(!d2.some(([x, y]) => Math.max(Math.abs(x - 10), Math.abs(y - 10)) < 2));
});

test('quickSeedProbe: a hit on the seed tile returns it alone', async () => {
  const hits = await quickSeedProbe({ zoom: 14, seedAt: () => [100, 200], probe: prober(new Set(['14/100/200'])) });
  assert.deepEqual(hits, [[100, 200]]);
});

test('quickSeedProbe: a hit two rings out is found after the nearer shells miss', async () => {
  const hits = await quickSeedProbe({
    zoom: 14, seedAt: () => [100, 200], probe: prober(new Set(['14/102/200'])),
  });
  assert.deepEqual(hits, [[102, 200]]);
});

test('quickSeedProbe: nothing served returns an empty list', async () => {
  const hits = await quickSeedProbe({ zoom: 15, seedAt: () => [16299, 16324], probe: prober(new Set()) });
  assert.deepEqual(hits, []);
});

// The castlevania ground truth, in tile coordinates: content at z14
// x8149/y8162 (the live site's own request), ancestors per the pyramid.
const SEED = [8149, 8162];
const castlevaniaLadder = () => {
  const served = new Set(['14/8149/8162']);
  for (let z = 8; z <= 13; z++) {
    const shift = 14 - z;
    served.add(`${z}/${8149 >> shift}/${8162 >> shift}`);
  }
  return served; // z15 absent: the page declared it, the CDN does not serve it
};

test('servedZoomRange: the castlevania ladder -- declared 15, served 8..14', async () => {
  const r = await servedZoomRange({ top: 14, seedHit: SEED, bottom: 8, probe: prober(castlevaniaLadder()) });
  assert.equal(r.min, 8);
  assert.equal(r.max, 14);
  assert.equal(r.hole, null);
});

test('servedZoomRange: a raised served bottom is measured, not assumed', async () => {
  const served = castlevaniaLadder();
  served.delete('8/127/127'); // z8 unserved even though the page declares it
  const r = await servedZoomRange({ top: 14, seedHit: SEED, bottom: 8, probe: prober(served) });
  assert.equal(r.min, 9);
  assert.equal(r.hole, null);
});

test('servedZoomRange: a mid-pyramid hole is detected, never silently cut', async () => {
  const served = castlevaniaLadder();
  served.delete('11/1018/1020'); // z12's child rung... the z11 ancestor unserved
  served.add('10/509/510'); // content below the hole: proves it is a hole
  const r = await servedZoomRange({ top: 14, seedHit: SEED, bottom: 8, probe: prober(served) });
  assert.equal(r.min, 12); // the contiguous range from the top
  assert.equal(r.hole, 11); // the first unserved rung, with served zooms below it
});

test('servedZoomRange: a single-zoom set has no rungs to walk', async () => {
  const r = await servedZoomRange({ top: 14, seedHit: SEED, bottom: 14, probe: prober(new Set()) });
  assert.equal(r.min, 14);
  assert.equal(r.hole, null);
});
