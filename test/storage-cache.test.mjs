// The /api/storage TTL cache (lib/storage.mjs createStorageCache): measured
// 2026-11-16, the uncached walk costs 11-13.6 s on the real archive and the
// hub page calls it on every load. Miss/hit/expiry/invalidate semantics are
// pinned here with a counting walk and an injected clock -- no fs, no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStorageCache } from '../src/lib/storage.mjs';

function fakeWalk(calls) {
  return async (maps, root) => {
    calls.push({ maps: JSON.stringify(maps), root });
    return { maps: maps.map((m) => m.key), totals: { all: maps.length } };
  };
}

test('storage cache: first call walks, second identical call is served from cache', async () => {
  const calls = [];
  let t = 0;
  const cache = createStorageCache({ walk: fakeWalk(calls), ttlMs: 60_000, now: () => t });
  const ready = [{ key: 'g/s', game: 'g', slug: 's' }];
  const a = await cache.get(ready, '/out');
  const b = await cache.get(ready, '/out');
  assert.equal(calls.length, 1); // one walk, two answers
  assert.deepEqual(a, b);
  cache.invalidate();
  await cache.get(ready, '/out');
  assert.equal(calls.length, 2); // invalidate forces the next walk
});

test('storage cache: expiry re-walks; a changed ready-list is a different key', async () => {
  const calls = [];
  let t = 0;
  const cache = createStorageCache({ walk: fakeWalk(calls), ttlMs: 60_000, now: () => t });
  const ready = [{ key: 'g/s', game: 'g', slug: 's' }];
  await cache.get(ready, '/out');
  t += 59_999;
  await cache.get(ready, '/out');
  assert.equal(calls.length, 1); // still inside the TTL
  t += 2;
  await cache.get(ready, '/out');
  assert.equal(calls.length, 2); // TTL expired -> re-walk

  const grown = [...ready, { key: 'g/t', game: 'g', slug: 't' }];
  await cache.get(grown, '/out');
  assert.equal(calls.length, 3); // new ready-list -> recompute, never stale-keyed
  assert.deepEqual(JSON.parse(calls[2].maps).map((m) => m.key), ['g/s', 'g/t']);
});
