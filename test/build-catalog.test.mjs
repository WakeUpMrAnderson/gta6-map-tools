// The sitemap-lag merge (src/pipeline/build-catalog.mjs, mergeApiGames): the
// pure admission rule that adds maps-API games the sitemap has not picked up
// yet. The incident it pins (2026-11-07): Ocarina of Time shipped 2026-11-05
// with live maps on mapgenie.io, stayed absent from sitemap.xml for days, and
// a catalog built from the sitemap alone never showed it. Hermetic on purpose:
// the function is pure, so no network and no out/ tree is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeApiGames } from '../src/pipeline/build-catalog.mjs';

// Field names and values are the real ones from /api/v1/maps (the embedded
// game object) as consumed by apiIndex().
function apiGame(over = {}) {
  return {
    title: 'Some Game',
    domain: 'mapgenie.io',
    status: 'AVAILABLE',
    maps: [
      { slug: 'map-a', enabled: true, available: true },
      { slug: 'map-b', enabled: true, available: true },
    ],
    ...over,
  };
}

test('a maps-API game the sitemap has not listed yet is merged with its live maps', () => {
  const merged = mergeApiGames(new Map(), new Map([['new-game', apiGame()]]));
  assert.deepEqual([...merged.keys()], ['new-game']);
  assert.deepEqual([...merged.get('new-game').slugs].sort(), ['map-a', 'map-b']);
  assert.equal(merged.get('new-game').title, 'Some Game');
});

test('sister-domain games stay excluded -- the API unlisted extras are legacy domains', () => {
  // rdr2, fallout76, division2, gta5, fallout-4: own domains, deliberately
  // absent from the mapgenie.io sitemap.
  const legacy = new Map([['rdr2', apiGame({ domain: 'rdr2map.com' })]]);
  assert.equal(mergeApiGames(new Map(), legacy).size, 0);
});

test('a game the sitemap already lists is never merged, even when the API knows extra maps', () => {
  const byGame = new Map([['listed-game', new Set(['map-a'])]]);
  const extra = new Map([['listed-game', apiGame({ maps: [{ slug: 'unlisted', enabled: true, available: true }] })]]);
  assert.equal(mergeApiGames(byGame, extra).size, 0);
});

test('WIP maps are kept: the game that exposed the lag shipped with WIP-only maps', () => {
  const wipOnly = new Map([['new-game', apiGame({
    maps: [{ slug: 'child-past', enabled: true, available: true, workInProgress: true }],
  })]]);
  const merged = mergeApiGames(new Map(), wipOnly);
  assert.deepEqual([...merged.get('new-game').slugs], ['child-past']);
});

test('a game with no enabled+available map is not merged', () => {
  const disabled = new Map([['new-game', apiGame({
    maps: [
      { slug: 'map-a', enabled: false, available: true },
      { slug: 'map-b', enabled: true, available: false },
    ],
  })]]);
  assert.equal(mergeApiGames(new Map(), disabled).size, 0);
});

test('a non-AVAILABLE game is not merged, but an absent status field is not a rejection', () => {
  assert.equal(mergeApiGames(new Map(), new Map([['g1', apiGame({ status: 'HIDDEN' })]])).size, 0);
  assert.equal(mergeApiGames(new Map(), new Map([['g2', apiGame({ status: null })]])).size, 1);
});
