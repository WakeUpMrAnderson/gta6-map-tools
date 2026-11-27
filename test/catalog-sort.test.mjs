// Unit tests for the catalog sort data (lib/catalog.mjs) — the parsers and
// comparators behind the hub's Featured / Latest / A-Z / Series sorts. Pure
// and fixture-driven: no network, no archive. The real-archive counterpart
// (the fields exist; the stored order is featured-ascending) is pinned by
// the P0 harness in hub-features.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHomeSort, seriesByGameId, nextDiscoveredAt, featuredCompare } from '../src/lib/catalog.mjs';

// Shaped like the real homepage (mapgenie.io/, measured 2026-11-22): lazy
// windows over a card's markup, plus the seriesGroups literal the page's
// script embeds.
const FIXTURE = `<!doctype html><html><body>
<div class="col-lg-3 game-card-wrapper" data-game-id="350">
  <h4 class="card-title">The Legend of Zelda: Ocarina of Time (Switch 2 Remake)</h4>
  <span class="release-date" style="display: none">1793836800</span>
  <span class="featured-order" style="display: none">0</span>
</div>
<div class="col-lg-3 game-card-wrapper" data-game-id="91">
  <h4 class="card-title">Far Cry 6</h4>
  <span class="release-date" style="display: none">1631232000</span>
  <span class="featured-order" style="display: none">1</span>
</div>
<script>
  const seriesGroups = [
    { "id": 4, "title": "The Legend of Zelda", "logo": null, "game_ids": [350, 28, 12] },
    { "id": 3, "title": "Far Cry", "logo": null, "game_ids": [91] }
  ];
</script>
</body></html>
`;

test('parseHomeSort: featured ranks and series groups come out of the homepage markup', () => {
  const { featuredByGameId, seriesGroups } = parseHomeSort(FIXTURE);
  assert.equal(featuredByGameId.get(350), 0);
  assert.equal(featuredByGameId.get(91), 1);
  assert.equal(featuredByGameId.size, 2);
  assert.deepEqual(seriesGroups, [
    { id: 4, title: 'The Legend of Zelda', game_ids: [350, 28, 12] },
    { id: 3, title: 'Far Cry', game_ids: [91] },
  ]);
});

test('parseHomeSort: missing or changed markup degrades to empty, never throws', () => {
  for (const bad of ['', null, undefined, '<html><body>nothing here</body></html>', 'const seriesGroups = [oops not json];']) {
    const { featuredByGameId, seriesGroups } = parseHomeSort(bad);
    assert.ok(featuredByGameId instanceof Map, 'a Map always comes back');
    assert.equal(featuredByGameId.size, 0);
    assert.deepEqual(seriesGroups, []);
  }
});

test('seriesByGameId: rank is the group order, pos the position within it, first mention wins', () => {
  const groups = [
    { id: 7, title: 'Grand Theft Auto', game_ids: [10, 305, 45] },
    { id: 4, title: 'The Legend of Zelda', game_ids: [350, 10] },   // 10 repeated: first mention stands
  ];
  const m = seriesByGameId(groups);
  assert.deepEqual(m.get(10), { id: 7, title: 'Grand Theft Auto', rank: 0, pos: 0 });
  assert.deepEqual(m.get(305), { id: 7, title: 'Grand Theft Auto', rank: 0, pos: 1 });
  assert.deepEqual(m.get(350), { id: 4, title: 'The Legend of Zelda', rank: 1, pos: 0 });
  assert.deepEqual(m.get(9999), undefined);
  assert.deepEqual(seriesByGameId(null).size, 0);
});

test('nextDiscoveredAt: old games keep their stamp, new games get now, one stamp per build', () => {
  const prev = [
    { id: 'hollow-knight/hallownest', discoveredAt: '2026-01-01T00:00:00.000Z' },
    { id: 'blasphemous/cvstodia', discoveredAt: '2026-02-02T00:00:00.000Z' },
  ];
  const now = '2026-11-22T00:00:00.000Z';
  const m = nextDiscoveredAt(prev, ['hollow-knight/hallownest', 'blasphemous/cvstodia', 'the-legend-of-zelda-ocarina-of-time/x'], now);
  assert.equal(m.get('hollow-knight/hallownest'), '2026-01-01T00:00:00.000Z', 'existing stamp survives a rebuild');
  assert.equal(m.get('blasphemous/cvstodia'), '2026-02-02T00:00:00.000Z');
  assert.equal(m.get('the-legend-of-zelda-ocarina-of-time/x'), now, 'a never-seen game is stamped now');
  // No previous catalog at all: everything seeds with now.
  for (const v of nextDiscoveredAt(null, ['a/x', 'b/y'], now).values()) assert.equal(v, now);
});

test('featuredCompare: ranked ascending, unranked last, name tie-break case-insensitive', () => {
  const games = [
    { name: 'zeta', featuredOrder: 5 },
    { name: 'alpha', featuredOrder: null },
    { name: 'Beta', featuredOrder: 0 },
    { name: 'alpha2', featuredOrder: null },
  ];
  const sorted = [...games].sort(featuredCompare);
  assert.deepEqual(sorted.map((g) => g.name), ['Beta', 'zeta', 'alpha', 'alpha2']);
  // A pair with equal ranks falls through to the name comparison.
  assert.equal(featuredCompare({ name: 'A', featuredOrder: 1 }, { name: 'b', featuredOrder: 1 }), -1);
});
