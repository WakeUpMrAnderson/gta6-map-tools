// Tests for lib/sweep.mjs -- the shared measurement core behind census-size.mjs
// and measure-all.mjs (BACKLOG section 4, the one-time sweep).
//
//   Run:  node --test test/sweep.test.mjs
//
// Deps: none. node:test + node:assert/strict, both built in. Fully offline:
// the network policy itself (resilientFetch/headSize: timeouts, bounded
// retries, 403-is-absent-never-retried) is pinned in test/size-index.test.mjs
// with an injected fetch; this file pins the pure decisions the sweep adds.
//
// WHY THIS EXISTS
// The sweep sizes ~775 unmirrored sitemap maps: ~13 GB of traffic HEAD-first,
// ~1.5 days at 4-way on a VPS (measured 2026-10-24, BACKLOG 4). Its economics
// rest on one property and a few small decisions:
//   1. The low-zoom trim -- body-GET ONE zoom (<= 4096 tiles), take the
//      modal-md5 content bbox, shift it up to zoomMax -- costs ~19k
//      requests/map HEAD-first instead of ~14k body GETs (~45 MB)/map for
//      measure.mjs's zoomMax-md5 trim, but it is only admissible if the
//      shifted rect provably CONTAINS the zoomMax content. Hence the property
//      tests below: a trim that cuts content silently undercounts a map.
//   2. planJobs is the generalized buildPlan that census-size.mjs now runs on;
//      if it drifts from buildPlan on registry maps, the refactor silently
//      changes what gets counted.
//   3. The refusal classification, the sweep-log round-trip and the skip/force
//      decision decide what a 1.5-day unattended run writes; a refusal lost
//      from the log is a map nobody retries, and a wrongly skipped map is a
//      hole in the catalog no run ever fills.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAPS, getMap } from '../src/lib/maps.mjs';
import { buildPlan } from '../src/lib/tiles.mjs';
import { DATA_ALLOWANCE } from '../src/lib/size.mjs';
import {
  appendSweepLog, bboxOf, candidateSetNames, contentBBox, holePattern, loadSweepLog,
  normalizeRegistryMap, planJobs, rectContains, rectTiles, refusalReason,
  refusalsInForce, shiftRectDown, shiftRectUp, shouldSkip, sweepEntry,
} from '../src/lib/sweep.mjs';

// Deterministic pseudo-randomness: fixed seeds, no flakiness.
function lcg(seed) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

// --- the low-zoom trim: shift arithmetic and the containment property ------

test('shiftRectUp is exact outward arithmetic; shift 0 is identity', () => {
  const r = { minX: 5, maxX: 5, minY: 7, maxY: 9 };
  assert.deepEqual(shiftRectUp(r, 0), r);
  // [5..5] at z covers [10..11] at z+1; [7..9] covers [14..19].
  assert.deepEqual(shiftRectUp(r, 1), { minX: 10, maxX: 11, minY: 14, maxY: 19 });
  assert.deepEqual(shiftRectUp(r, 2), { minX: 20, maxX: 23, minY: 28, maxY: 39 });
  // Downshift is the familiar pyramid nesting buildPlan uses.
  assert.deepEqual(shiftRectDown({ minX: 10, maxX: 11, minY: 14, maxY: 19 }, 1), { minX: 5, maxX: 5, minY: 7, maxY: 9 });
  assert.equal(rectTiles({ minX: 0, maxX: 63, minY: 0, maxY: 63 }), 4096);
});

test('contentBBox: void margins drop, content survives, all-void is null', () => {
  // 6x6 rect, void everywhere except a 2x2 content block.
  const rect = { minX: 100, maxX: 105, minY: 200, maxY: 205 };
  const content = new Set(['102,202', '103,202', '102,203', '103,203']);
  const hashAt = (x, y) => (content.has(`${x},${y}`) ? `content-${x}-${y}` : 'void');
  assert.deepEqual(contentBBox(rect, hashAt), { minX: 102, maxX: 103, minY: 202, maxY: 203 });
  // No repeating hash -> nothing is provably void -> nothing is dropped
  // (the same >= 2 rule as measure.mjs's census and trimVoidEdges).
  const unique = (x, y) => `c${x}-${y}`;
  assert.deepEqual(contentBBox(rect, unique), rect);
  // All void -> no content signal -> the caller refuses (no-content).
  assert.equal(contentBBox(rect, () => 'void'), null);
  // Absent (null) tiles are neither void nor content: they simply do not
  // extend the bbox, but they do not block a side from trimming either --
  // for sizing an absent tile is 0 bytes, and the census counts it.
  const holed = (x, y) => (x === 102 && y === 202 ? null : content.has(`${x},${y}`) ? `content-${x}-${y}` : 'void');
  assert.deepEqual(contentBBox(rect, holed), { minX: 102, maxX: 103, minY: 202, maxY: 203 });
});

test('PROPERTY: a low-zoom content bbox shifted up contains the zoomMax content, never cuts it', () => {
  // For each fixture: true zoomMax content = a random blob; the low-zoom view
  // a set's trim would see (parent hash = void iff no child is content, with
  // a random void margin around it); the trim = contentBBox at the low zoom,
  // shifted up. The shifted rect must contain EVERY true content cell (never
  // a cut) and must stay inside the walked rect (the trim only ever shrinks).
  for (const [seed, shift] of [[11, 1], [12, 2], [13, 3], [14, 1], [15, 4], [16, 2]]) {
    const rand = lcg(seed);
    const base = 4000; // away from 0 so a shifted edge cannot hide at origin
    const size = 16 << shift;
    const content = [];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (rand() < 0.4) content.push([base + x, base + y]);
      }
    }
    // Guard the guard: a fixture without content tests nothing.
    assert.ok(content.length >= 8, `fixture seed=${seed} produced too little content`);
    const contentAtMax = bboxOf(content);

    // The low-zoom view of the walked rect: content's low bbox plus a random
    // void margin on each side (the ring walk pads to the 403 boundary).
    const lowContent = bboxOf(content.map(([x, y]) => [x >> shift, y >> shift]));
    const margin = { l: Math.floor(rand() * 5), r: Math.floor(rand() * 5), t: Math.floor(rand() * 5), b: Math.floor(rand() * 5) };
    const lowWalked = {
      minX: lowContent.minX - margin.l, maxX: lowContent.maxX + margin.r,
      minY: lowContent.minY - margin.t, maxY: lowContent.maxY + margin.b,
    };
    const hashAt = (a, b) => {
      const has = content.some(([x, y]) => (x >> shift) === a && (y >> shift) === b);
      return has ? `content-${a}-${b}` : 'void'; // void repeats -> modal
    };
    const trimmed = contentBBox(lowWalked, hashAt);
    assert.ok(trimmed, `fixture seed=${seed}: contentBBox returned null despite real content`);
    assert.deepEqual(trimmed, lowContent, `fixture seed=${seed}: the trim must cut exactly the void margin`);
    const shifted = shiftRectUp(trimmed, shift);
    for (const [x, y] of content) {
      assert.ok(
        rectContains(shifted, x, y),
        `fixture seed=${seed}: shifted rect x${shifted.minX}..${shifted.maxX} y${shifted.minY}..${shifted.maxY} cuts content at ${x},${y}`
      );
    }
    // The trim never grows the rect: the shifted bbox stays inside the walked
    // rect scaled back up.
    const walkedAtMax = shiftRectUp(lowWalked, shift);
    for (const [x, y] of content) assert.ok(rectContains(walkedAtMax, x, y));
    assert.ok(shifted.minX >= walkedAtMax.minX && shifted.maxX <= walkedAtMax.maxX);
    assert.ok(shifted.minY >= walkedAtMax.minY && shifted.maxY <= walkedAtMax.maxY);
  }
});

test('PROPERTY: content touching every edge of the walked rect survives the trim+shift', () => {
  // The tightest case: content fills the walked rect's edges, so no side may
  // be trimmed at all, at any shift level.
  for (const shift of [1, 2, 3]) {
    const rect = { minX: 300, maxX: 303, minY: 700, maxY: 703 };
    const hashAt = (a, b) => `content-${a}-${b}`; // every tile content, all distinct
    const trimmed = contentBBox(rect, hashAt);
    assert.deepEqual(trimmed, rect);
    const shifted = shiftRectUp(trimmed, shift);
    // Every child of a low-zoom content tile is potential zoomMax content and
    // must land inside the shifted rect -- in particular the outermost
    // children of the corner tiles, which a rect that "cuts" would lose.
    const span = 1 << shift;
    for (const [a, b] of [[rect.minX, rect.minY], [rect.maxX, rect.maxY]]) {
      for (const dx of [0, span - 1]) {
        for (const dy of [0, span - 1]) {
          assert.ok(
            rectContains(shifted, (a << shift) + dx, (b << shift) + dy),
            `shift=${shift}: child (${(a << shift) + dx},${(b << shift) + dy}) fell outside x${shifted.minX}..${shifted.maxX} y${shifted.minY}..${shifted.maxY}`
          );
        }
      }
    }
  }
});

// --- candidateSetNames: the fallback probe list -----------------------------

// The versioned families are the only names a fresh clone can pin:
// maps.generated.json is gitignored machine state (lib/maps.mjs merges it when
// present), so the hub-added page-specific sets (observed: phase-one-v2,
// purified-v2) exist only on a machine that has it. The union behavior itself
// is pinned through candidateSetNames' registry parameter, not machine state.
const STATIC_SET_NAMES = [
  'default-v1', 'default-v2', 'default-v3', 'default-v4', 'default-v5',
  'default-v6', 'default-v7', 'default-v8', 'default-v9',
  'titles-v1', 'titles-v2', 'titles-v3', 'titles-v4',
  'clean-v1', 'clean-v2', 'clean-v3', 'clean-v4',
];

test('candidateSetNames() defaults to the live registry: families present, bounded', () => {
  const names = candidateSetNames();
  for (const expected of STATIC_SET_NAMES) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }
  // Bounded, with no minimum beyond the families: the list grows only as fast
  // as the registry (its bounded source of truth), and a fresh clone's
  // registry is the one static map. The cap is a tripwire against runaway
  // growth, not a measured limit -- 60 names would worst-case
  // 60 x 2 orders x 13 zooms = 1560 probe HEADs, and probeTileSets' deadline
  // guard bounds the run regardless.
  assert.ok(names.length <= 60, `unbounded: ${names.length}`);
  // The default is wired to the same MAPS this test imports, so registry
  // coverage holds by construction on every machine: every set name any
  // registry map (including hub-generated ones) carries must be probeable --
  // a registry name outside the list means the fallback can never find that
  // map's tiles. (normalizeRegistryMap's object-set shape maps to .name.)
  assert.deepEqual(candidateSetNames(MAPS), names);
  const registrySets = new Set(
    Object.values(MAPS).flatMap((m) => (m.tileSets ?? []).map((s) => (typeof s === 'string' ? s : s.name)))
  );
  for (const s of registrySets) {
    assert.ok(names.includes(s), `registry set '${s}' is not in candidateSetNames()`);
  }
});

test('candidateSetNames(registry) unions registry sets: added, deduped, order stable', () => {
  // A fixture stands in for the generated registry (machine state): the
  // page-specific names must join the probe list, family names already in
  // the static block must not duplicate, maps without sets contribute nothing.
  const fixture = {
    'some-game/phase-one': { tileSets: ['phase-one-v2', 'titles-v1'] },
    'some-game/purified': { tileSets: ['purified-v2', 'default-v1', 'clean-v1'] },
    'some-game/barren': { tileSets: [] },
    'some-game/bare': {}, // no tileSets field at all -- the ?? [] path
  };
  const names = candidateSetNames(fixture);
  // Order stable: the static block keeps its exact prefix, the registry-only
  // names follow in first-seen registry order.
  assert.deepEqual(names.slice(0, STATIC_SET_NAMES.length), STATIC_SET_NAMES);
  assert.deepEqual(names.slice(STATIC_SET_NAMES.length), ['phase-one-v2', 'purified-v2']);
  // Dedupe: a registry name that is also a family name appears exactly once.
  for (const dup of ['titles-v1', 'default-v1', 'clean-v1']) {
    assert.equal(names.filter((n) => n === dup).length, 1, `${dup} duplicated`);
  }
  assert.equal(names.length, STATIC_SET_NAMES.length + 2);
});

// --- refusal classification (pure) -------------------------------------------

test('refusalReason: the three plan rules', () => {
  assert.equal(refusalReason({ seedHits: false }), 'no-seed');
  assert.equal(refusalReason({ seedHits: false, probed: 50, errors: 0, rect: null }), 'no-seed');
  // >1% HEAD errors: 2/100 refuses, 1/100 does not (strictly greater).
  assert.equal(refusalReason({ probed: 100, errors: 2, rect: null }), 'head-errors');
  assert.equal(refusalReason({ probed: 100, errors: 1, rect: null }), null);
  assert.equal(refusalReason({ probed: 4371, errors: 44, rect: null }), 'head-errors');
  assert.equal(refusalReason({ probed: 4371, errors: 43, rect: null }), null);
  // World edge at zoomMax: 0 or 2^zoomMax-1 on either axis (16383 at z14).
  const clean = { minX: 8144, maxX: 8176, minY: 8149, maxY: 8169 };
  assert.equal(refusalReason({ rect: clean, zoomMax: 14 }), null);
  assert.equal(refusalReason({ rect: { ...clean, maxX: 16383 }, zoomMax: 14 }), 'world-edge');
  assert.equal(refusalReason({ rect: { ...clean, minY: 0 }, zoomMax: 14 }), 'world-edge');
  // 8191 at z14 is NOT an edge (kyoto's content legitimately touches it).
  assert.equal(refusalReason({ rect: { ...clean, maxY: 8191 }, zoomMax: 14 }), null);
});

// --- sweep log: append/read round-trip ---------------------------------------

test('sweep log round-trip: missing file is [], appends preserve order, no tmp left', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sweep-log-'));
  try {
    const file = path.join(dir, 'sweep-log.json');
    assert.deepEqual(await loadSweepLog(file), []);
    await appendSweepLog([{ key: 'game/a', reason: 'world-edge', at: '2026-10-24T00:00:00.000Z' }], file);
    await appendSweepLog([
      { key: 'game/b', reason: 'no-seed', at: '2026-10-24T00:01:00.000Z' },
      { key: 'game/c', reason: 'budget-exceeded', at: '2026-10-24T00:02:00.000Z' },
    ], file);
    const log = await loadSweepLog(file);
    assert.deepEqual(log.map((e) => e.key), ['game/a', 'game/b', 'game/c']);
    assert.deepEqual(log.map((e) => e.reason), ['world-edge', 'no-seed', 'budget-exceeded']);
    // Atomic write discipline (lib/atomic.mjs): no stray .part.
    const leftovers = (await readdir(dir)).filter((f) => f.includes('.part'));
    assert.deepEqual(leftovers, []);
    // A completed index entry for the same key supersedes older log records;
    // an incomplete one does not (the map still needs a re-census).
    const index = {
      'game/a': { complete: true, countedAt: '2026-10-24T05:00:00.000Z' }, // later than the refusal
      'game/b': { complete: true, countedAt: '2026-10-23T00:00:00.000Z' }, // earlier than the refusal
      'game/c': { complete: false, countedAt: '2026-10-24T06:00:00.000Z' },
    };
    assert.deepEqual(refusalsInForce(log, index).map((e) => e.key), ['game/b', 'game/c']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- skip/force decision ------------------------------------------------------

test('shouldSkip: complete entries skip (unless --force), incomplete re-run, registry always skips', () => {
  const index = {
    'game/censused': { complete: true, countedAt: '2026-10-23T00:00:00.000Z' },
    'game/media-unknown': { complete: false, countedAt: '2026-10-23T00:00:00.000Z' },
  };
  const registry = { 'hollow-knight/hallownest': {} };

  // Unknown key: run.
  assert.deepEqual(shouldSkip('game/never-seen', { index, registry }), { skip: false });
  // Complete entry: skipped without --force, re-run with --force.
  assert.deepEqual(shouldSkip('game/censused', { index, registry, force: false }), { skip: true, reason: 'indexed' });
  assert.deepEqual(shouldSkip('game/censused', { index, registry, force: true }), { skip: false });
  // Incomplete entry (media unknown): re-run -- only complete is done.
  assert.deepEqual(shouldSkip('game/media-unknown', { index, registry, force: false }), { skip: false });
  // Registry key: ALWAYS skipped, --force included -- census-size.mjs owns
  // registry maps (their rect is a human-verified registry fact).
  assert.deepEqual(shouldSkip('hollow-knight/hallownest', { index, registry, force: false }), { skip: true, reason: 'registered' });
  assert.deepEqual(shouldSkip('hollow-knight/hallownest', { index, registry, force: true }), { skip: true, reason: 'registered' });
});

// --- planJobs: the generalized buildPlan --------------------------------------

test('planJobs is byte-identical to buildPlan for every registry map (census-size refactor parity)', () => {
  for (const key of Object.keys(MAPS)) {
    const raw = getMap(key);
    assert.deepEqual(planJobs(normalizeRegistryMap(raw)), buildPlan(raw), `parity broken for ${key}`);
  }
  // The --entry ad-hoc shape (string tileSets, MAPS-shaped) normalizes the
  // same way census-size.mjs feeds it.
  const adHoc = {
    key: 'some-game/some-map', game: 'some-game', slug: 'some-map',
    tilePath: 'some-game/some-map', tileSets: ['default-v1'],
    zoomMin: 8, zoomMax: 14,
    rect: { minX: 8144, maxX: 8176, minY: 8149, maxY: 8169 },
  };
  assert.deepEqual(planJobs(normalizeRegistryMap(adHoc)), buildPlan(adHoc));
});

test('buildPlan honors per-map axis: xy maps swap the URL segments, yx is the default', () => {
  // caribbean-sea's template keys {z}/{x}/{y} while every other registered map
  // keys {z}/{y}/{x} (measured from the pages 2026-10-24); a mirror built with
  // the wrong order is the whole map transposed. Registry `axis` carries which.
  const base = {
    tilePath: 'g/m', tileSets: ['default-v1'], zoomMin: 14, zoomMax: 14,
    rect: { minX: 10, maxX: 11, minY: 20, maxY: 21 },
  };
  const yx = buildPlan(base).map((j) => j.remote).sort();
  const xy = buildPlan({ ...base, axis: 'xy' }).map((j) => j.remote).sort();
  assert.ok(yx.includes('g/m/default-v1/14/20/10.jpg'), 'default order is {z}/{y}/{x}');
  assert.ok(xy.includes('g/m/default-v1/14/10/20.jpg'), 'xy order is {z}/{x}/{y}');
  assert.equal(xy.length, yx.length, 'same tile count either way');
  assert.notDeepEqual(xy, yx, 'the segment order must actually differ');
});

test('planJobs honors per-set axis order and per-set zoom ranges', () => {
  // caribbean-sea's pattern is {z}/{x}/{y} -- the axis order is per map and
  // must come from the site's template, never be assumed.
  const xy = {
    tilePath: 'g/s', zoomMin: 14, zoomMax: 14,
    rect: { minX: 1, maxX: 2, minY: 3, maxY: 4 },
    tileSets: [{ name: 'default-v1', order: 'xy', minZoom: 14, maxZoom: 14 }],
  };
  assert.deepEqual(planJobs(xy).map((j) => j.remote), [
    'g/s/default-v1/14/1/3.jpg', 'g/s/default-v1/14/2/3.jpg',
    'g/s/default-v1/14/1/4.jpg', 'g/s/default-v1/14/2/4.jpg',
  ]);
  // A set with a narrower zoom range than the map contributes only its own
  // zooms; a per-set tilePath (the page pattern's own prefix) wins over the
  // map's.
  const mixed = {
    tilePath: 'g/s', zoomMin: 8, zoomMax: 15,
    rect: { minX: 512, maxX: 513, minY: 512, maxY: 513 },
    tileSets: [
      { name: 'default-v2', order: 'yx', minZoom: 9, maxZoom: 15 },
      { name: 'titles-v1', order: 'yx', minZoom: 8, maxZoom: 14, tilePath: 'other-game/other-map' },
    ],
  };
  const jobs = planJobs(mixed);
  const zs = (set) => [...new Set(jobs.filter((j) => j.set === set).map((j) => j.z))].sort((a, b) => a - b);
  assert.deepEqual(zs('default-v2'), [9, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(zs('titles-v1'), [8, 9, 10, 11, 12, 13, 14]);
  assert.ok(jobs.filter((j) => j.set === 'titles-v1').every((j) => j.remote.startsWith('other-game/other-map/titles-v1/')));
});

// --- sweepEntry: the index entry shape ----------------------------------------

test('sweepEntry: census-size shape plus setsProbed and axisOrder, exact arithmetic', () => {
  const tiles = { total: 4371, tilesBytes: 16_089_261, absentTiles: 0, errors: 0 };
  const media = { mediaBytes: 5_471_364, mediaCount: 5, mediaComplete: true };
  const entry = sweepEntry({
    tiles,
    media,
    setsProbed: false,
    axisOrder: { 'default-v2': 'yx' },
  });
  assert.deepEqual(entry, {
    tilesBytes: 16_089_261,
    tileCount: 4371,
    absentTiles: 0,
    mediaBytes: 5_471_364,
    mediaCount: 5,
    dataAllowance: DATA_ALLOWANCE,
    totalBytes: 16_089_261 + 5_471_364 + DATA_ALLOWANCE,
    complete: true,
    countedAt: entry.countedAt,
    setsProbed: false,
    axisOrder: { 'default-v2': 'yx' },
  });
  assert.ok(!Number.isNaN(Date.parse(entry.countedAt)), 'countedAt is an ISO timestamp');

  // Media unknown -> complete:false, mediaBytes:null, totalBytes carries the
  // 0 -- the exact-or-nothing rule; never a guessed media total.
  const incomplete = sweepEntry({
    tiles,
    media: { mediaBytes: null, mediaCount: 0, mediaComplete: false },
    setsProbed: true,
    axisOrder: {},
  });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.mediaBytes, null);
  assert.equal(incomplete.totalBytes, 16_089_261 + DATA_ALLOWANCE);
  assert.equal(incomplete.setsProbed, true);
  // setsProbed defaults to false when the caller says nothing (the page path).
  assert.equal(sweepEntry({ tiles, media, axisOrder: {} }).setsProbed, false);
});

// The interior-hole diagnostics behind measure.mjs's top-rung clamp (measured
// 2026-11-16: phantom-blade-zero/crimson-forest 403s exactly one x-column at
// z15 while z14 is solid -- a CDN seam, not content shape).
test('holePattern: a single column is named as such (the crimson-forest seam)', () => {
  const cells = Array.from({ length: 33 }, (_, i) => ({ x: 16319, y: 16301 + i }));
  const p = holePattern(cells);
  assert.equal(p.kind, 'column');
  assert.equal(p.x, 16319);
  assert.equal(p.count, 33);
  assert.match(p.describe, /column x=16319/);
});

test('holePattern: a single row, and a spread region with its bbox', () => {
  const row = holePattern([{ x: 10, y: 500 }, { x: 40, y: 500 }]);
  assert.equal(row.kind, 'row');
  assert.equal(row.y, 500);

  const region = holePattern([{ x: 1, y: 2 }, { x: 5, y: 8 }, { x: 3, y: 4 }]);
  assert.equal(region.kind, 'region');
  assert.deepEqual(region.bbox, { minX: 1, maxX: 5, minY: 2, maxY: 8 });
  assert.match(region.describe, /3 holes spread/);
});

test('holePattern: empty input says so', () => {
  assert.equal(holePattern([]).kind, 'none');
});

test('shiftRectDown: the clamp footprint floors every edge into the parent zoom', () => {
  // The measured crimson-forest case: z15 rect x16286..16352 y16301..16333.
  const p = shiftRectDown({ minX: 16286, maxX: 16352, minY: 16301, maxY: 16333 }, 1);
  assert.deepEqual(p, { minX: 8143, maxX: 8176, minY: 8150, maxY: 8166 });
});
