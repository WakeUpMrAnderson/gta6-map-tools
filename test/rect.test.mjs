// Tests for lib/rect.mjs -- rect trimming for hub-added maps (BACKLOG item 5).
//
//   Run:  node --test test/rect.test.mjs
//
// Deps: none. node:test + node:assert/strict, both built in. No network, no
// disk, no fixtures. Pure decision logic over hash maps.
//
// WHY THIS EXISTS
// Ring expansion in measure.mjs walks until it finds an entirely-403 ring. On
// the hub-added maps there is no 403 boundary: the tile grid simply ends at the
// world corner, so the walk void-walked to the edge and the registry absorbed
// the padding -- caribbean-sea registered 108x128 while its true content is
// 64x64 (~70% void), which is why its tiles read as a strip. The fix is to trim
// edges whose every tile hashes to the map's one blank tile (modal md5,
// measured on disk 2026-10-24: 2401 B hallownest, 1055 B caribbean, 2419 B both
// onimusha maps) and refuse any rect that still touches a world edge -- the
// grid end, not a content boundary. Kyoto-imperial-palace shows why ONLY world
// edges refuse: its content legitimately touches y8191 at z14, which is not an
// edge (16383 is), so that row must survive trimming.
//
// These functions decide what gets pasted into lib/maps.mjs, so every rule is
// pinned: an edge with one non-void tile blocks that side, a rect that is all
// void yields null (the caller refuses), and a tie in modalHashOf resolves
// deterministically (first hash to reach its count wins, matching the content
// census in measure.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modalHashOf, touchesWorldEdge, trimVoidEdges } from '../src/lib/rect.mjs';

// A rect whose every tile is VOID except the given content cells. Simulates a
// zoomMax rect after measure.mjs's interior pass: hashAt always answers, void
// is one repeated hash, content is any other hash.
function makeVoidRect(rect, content = []) {
  const voidHash = 'void';
  const contentSet = new Map(content.map(([x, y]) => [`${x},${y}`, `c${x},${y}`]));
  return {
    rect,
    modalHash: voidHash,
    hashAt: (x, y) => contentSet.get(`${x},${y}`) ?? voidHash,
  };
}

// --- trimVoidEdges -----------------------------------------------------------

test('void margins on all four sides trim to the content bbox', () => {
  const { rect, hashAt } = makeVoidRect(
    { minX: 100, maxX: 119, minY: 200, maxY: 219 },
    [[105, 205], [110, 210]],
  );
  const t = trimVoidEdges(rect, hashAt);
  assert.deepEqual(t.rect, { minX: 105, maxX: 110, minY: 205, maxY: 210 });
  assert.equal(t.modalHash, 'void');
});

test('a rect with no void margin returns itself unchanged', () => {
  const r = { minX: 10, maxX: 15, minY: 20, maxY: 25 };
  const { rect, hashAt } = makeVoidRect(r, [[10, 20], [15, 25], [12, 22]]);
  const t = trimVoidEdges(rect, hashAt);
  assert.deepEqual(t.rect, r);
});

test('a lone distinct-hash tile on an edge blocks that side', () => {
  // Content mostly interior, but one tile sits on maxX: the right side must
  // survive even though every other tile in that column is void.
  const { rect, hashAt } = makeVoidRect(
    { minX: 0, maxX: 9, minY: 0, maxY: 9 },
    [[3, 3], [9, 5]],
  );
  const t = trimVoidEdges(rect, hashAt);
  assert.deepEqual(t.rect, { minX: 3, maxX: 9, minY: 3, maxY: 5 });
});

test('all-void input returns rect null (caller must refuse)', () => {
  const { rect, hashAt } = makeVoidRect({ minX: 5, maxX: 8, minY: 5, maxY: 8 });
  const t = trimVoidEdges(rect, hashAt);
  assert.equal(t.rect, null);
  assert.equal(t.modalHash, 'void');
});

test('asymmetric margins trim independently', () => {
  // 8 void rows on top but none on the bottom, 3 void columns left, 1 right.
  const { rect, hashAt } = makeVoidRect(
    { minX: 0, maxX: 19, minY: 0, maxY: 15 },
    [[3, 8], [18, 15]],
  );
  const t = trimVoidEdges(rect, hashAt);
  assert.deepEqual(t.rect, { minX: 3, maxX: 18, minY: 8, maxY: 15 });
});

test('1x1 content in a big void rect trims to that tile', () => {
  const { rect, hashAt } = makeVoidRect(
    { minX: 0, maxX: 99, minY: 0, maxY: 99 },
    [[50, 50]],
  );
  const t = trimVoidEdges(rect, hashAt);
  assert.deepEqual(t.rect, { minX: 50, maxX: 50, minY: 50, maxY: 50 });
});

test('a fully void rect returns null (caller must refuse)', () => {
  // Multi-tile so the void hash repeats and becomes the modal (a lone tile seen
  // once is not evidence of void -- see the modalHashOf tests).
  const { rect, hashAt } = makeVoidRect({ minX: 5, maxX: 8, minY: 5, maxY: 6 });
  const t = trimVoidEdges(rect, hashAt);
  assert.equal(t.rect, null);
  assert.equal(t.modalHash, 'void');
});

test('a 1x1 rect whose only tile is content returns itself', () => {
  const r = { minX: 7, maxX: 7, minY: 7, maxY: 7 };
  const { rect, hashAt } = makeVoidRect(r, [[7, 7]]);
  assert.deepEqual(trimVoidEdges(rect, hashAt).rect, r);
});

test('a hashAt that answers null blocks trimming on that side (unknown is not void)', () => {
  // The 403 holes refusal in measure.mjs should make this unreachable live,
  // but the contract must hold: an unknown tile is not evidence of void. One
  // null at (4,5) blocks BOTH the right side (column x=4) and the bottom side
  // (row y=5) even though every other tile around them is void.
  const inner = makeVoidRect(
    { minX: 0, maxX: 5, minY: 0, maxY: 5 },
    [[2, 2]],
  );
  const t = trimVoidEdges(inner.rect, (x, y) => (x === 4 && y === 5 ? null : inner.hashAt(x, y)));
  assert.deepEqual(t.rect, { minX: 2, maxX: 4, minY: 2, maxY: 5 });
});

test('no repeating hash at all -> nothing is provably void, rect returned as-is', () => {
  const r = { minX: 0, maxX: 1, minY: 0, maxY: 0 };
  const t = trimVoidEdges(r, (x, y) => `unique-${x},${y}`);
  assert.deepEqual(t.rect, r);
  assert.equal(t.modalHash, null);
});

test('the measured zoomMax rects trim to the disk content bboxes (2026-10-24 ground truth)', () => {
  // Shapes (not hashes) from the disk census: build a void rect over each
  // registered rect with content exactly where the disk md5 gate found it.
  const cases = [
    // registry rect, content bbox
    [{ minX: 8128, maxX: 8191, minY: 8131, maxY: 8189 }, { minX: 8144, maxX: 8176, minY: 8149, maxY: 8169 }], // hallownest (both sets)
    [{ minX: 16276, maxX: 16383, minY: 16256, maxY: 16383 }, { minX: 16288, maxX: 16351, minY: 16288, maxY: 16351 }], // caribbean-sea
    [{ minX: 16256, maxX: 16376, minY: 16256, maxY: 16383 }, { minX: 16299, maxX: 16337, minY: 16298, maxY: 16344 }], // kiyomizu-dera
    [{ minX: 8128, maxX: 8191, minY: 8128, maxY: 8191 }, { minX: 8128, maxX: 8180, minY: 8131, maxY: 8191 }], // kyoto (content touches y8191)
  ];
  for (const [registry, content] of cases) {
    const cells = [];
    for (let y = content.minY; y <= content.maxY; y++)
      for (let x = content.minX; x <= content.maxX; x++) cells.push([x, y]);
    const { rect, hashAt } = makeVoidRect(registry, cells);
    const t = trimVoidEdges(rect, hashAt);
    assert.deepEqual(t.rect, content, `registry ${JSON.stringify(registry)} must trim to ${JSON.stringify(content)}`);
  }
});

// --- touchesWorldEdge --------------------------------------------------------

test('touchesWorldEdge: 0 on either axis is an edge', () => {
  const z = 14;
  assert.equal(touchesWorldEdge({ minX: 0, maxX: 10, minY: 5, maxY: 9 }, z), true);
  assert.equal(touchesWorldEdge({ minX: 5, maxX: 10, minY: 0, maxY: 9 }, z), true);
});

test('touchesWorldEdge: 2^zoomMax-1 on either axis is an edge', () => {
  const z = 14, last = 2 ** 14 - 1;
  assert.equal(touchesWorldEdge({ minX: 5, maxX: last, minY: 5, maxY: 9 }, z), true);
  assert.equal(touchesWorldEdge({ minX: 5, maxX: 10, minY: 5, maxY: last }, z), true);
});

test('touchesWorldEdge: 8191 at z14 is NOT an edge (kyoto content legitimately ends there)', () => {
  assert.equal(touchesWorldEdge({ minX: 8128, maxX: 8180, minY: 8131, maxY: 8191 }, 14), false);
});

test('touchesWorldEdge: 16383 at z14 IS an edge (the caribbean void-walk)', () => {
  assert.equal(touchesWorldEdge({ minX: 16276, maxX: 16383, minY: 16256, maxY: 16383 }, 14), true);
  // At z15 the world edge is 32767, so a rect ending at 16383 there is interior
  // -- which is exactly why the trimmed caribbean rect passes the refusal.
  assert.equal(touchesWorldEdge({ minX: 16276, maxX: 16383, minY: 16256, maxY: 16383 }, 15), false);
});

test('touchesWorldEdge: an interior rect at any zoom is not an edge', () => {
  assert.equal(touchesWorldEdge({ minX: 8128, maxX: 8191, minY: 8131, maxY: 8189 }, 14), false);
  assert.equal(touchesWorldEdge({ minX: 16288, maxX: 16351, minY: 16288, maxY: 16351 }, 15), false);
});

// --- modalHashOf -------------------------------------------------------------

test('modalHashOf: a clear winner wins', () => {
  const hashes = ['a', 'b', 'a', 'a', 'c', 'b'];
  assert.equal(modalHashOf(hashes), 'a');
});

test('modalHashOf: a tie keeps the first hash to reach its count (documented choice)', () => {
  // Both occur twice -> 'a' (first to reach 2; strict > never replaces it).
  // ['b','a','b','a'] -> 'b' reaches 2 first. Same rule as the content census
  // in measure.mjs. Counts of 1 never win (a seen-once hash is not evidence of
  // void), so ties only arise at count >= 2.
  assert.equal(modalHashOf(['a', 'a', 'b', 'b']), 'a');
  assert.equal(modalHashOf(['b', 'a', 'b', 'a']), 'b');
  assert.equal(modalHashOf(['c', 'a', 'c', 'a', 'b', 'b']), 'c');
});

test('modalHashOf: no hash repeats -> null (seen-once is not evidence of void)', () => {
  assert.equal(modalHashOf(['a', 'b', 'c']), null);
  assert.equal(modalHashOf([]), null);
  assert.equal(modalHashOf(['a']), null);
});

test('modalHashOf: nulls are excluded from the count', () => {
  // Nulls stand for absent (403) tiles in the caller; they must never win nor
  // block a real modal.
  assert.equal(modalHashOf([null, null, null, 'a']), null); // 'a' seen once
  assert.equal(modalHashOf([null, 'a', null, 'a', 'b']), 'a');
  assert.equal(modalHashOf([null, null]), null);
});
