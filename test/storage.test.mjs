// The storage accounting behind the drawer's Storage section (BACKLOG 8):
// dirBytes on a known tree, category paths, and storageFor's ordering,
// largest-map scaling and totals. Pure fs on a temp tree — no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dirBytes, mapStoragePaths, storageFor } from '../src/lib/storage.mjs';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'mg-storage-'));
  const put = async (rel, bytes) => {
    const p = path.join(root, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, Buffer.alloc(bytes));
  };
  return { root, put, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('dirBytes sums a tree recursively and treats a missing dir as 0', async () => {
  const { root, put, cleanup } = await fixture();
  try {
    await put('tiles/g/m/a.jpg', 100);
    await put('tiles/g/m/sub/b.jpg', 250);
    await put('tiles/g/m/sub/c.jpg', 50);
    assert.equal(await dirBytes(path.join(root, 'tiles/g/m')), 400);
    assert.equal(await dirBytes(path.join(root, 'tiles/absent')), 0);
  } finally { await cleanup(); }
});

test('mapStoragePaths: the three categories live under the archive root', () => {
  const p = mapStoragePaths('hollow-knight', 'hallownest', '/out');
  assert.equal(p.tiles.replace(/\\/g, '/'), '/out/tiles/hollow-knight/hallownest');
  assert.equal(p.media.replace(/\\/g, '/'), '/out/media/hollow-knight/hallownest');
  assert.equal(p.data.replace(/\\/g, '/'), '/out/data/hollow-knight/hallownest');
});

test('storageFor: totals, largest, descending order, empty dirs count as 0', async () => {
  const { root, put, cleanup } = await fixture();
  try {
    // big: 1000 tiles + 500 media + 0 data = 1500 (largest)
    await put('tiles/g/big/a.jpg', 1000);
    await put('media/g/big/b.png', 500);
    // small: 10 tiles + 20 media + 5 data = 35
    await put('tiles/g/small/a.jpg', 10);
    await put('media/g/small/b.png', 20);
    await put('data/g/small/c.json', 5);
    const maps = [{ key: 'g/small', game: 'g', slug: 'small' }, { key: 'g/big', game: 'g', slug: 'big' }];
    const r = await storageFor(maps, root);
    assert.deepEqual(r.maps.map((m) => m.key), ['g/big', 'g/small']);
    assert.equal(r.largest, 1500);
    const big = r.maps[0], small = r.maps[1];
    assert.equal(big.tiles, 1000); assert.equal(big.media, 500); assert.equal(big.data, 0);
    assert.equal(big.tiles + big.media + big.data, big.total);
    assert.equal(small.total, 35);
    assert.deepEqual(r.totals, { tiles: 1010, media: 520, data: 5, all: 1535 });
  } finally { await cleanup(); }
});

test('storageFor: no maps -> empty result and zero largest', async () => {
  const { root, cleanup } = await fixture();
  try {
    const r = await storageFor([], root);
    assert.deepEqual(r.maps, []);
    assert.equal(r.largest, 0);
    assert.equal(r.totals.all, 0);
  } finally { await cleanup(); }
});

test('storageFor: an optimize record adds mediaSavedBytes + convertedAt; no record leaves the shape unchanged', async () => {
  const { root, put, cleanup } = await fixture();
  try {
    await put('tiles/g/big/a.jpg', 1000);
    await put('media/g/big/b.png', 500);
    await put('tiles/g/small/a.jpg', 10);
    const rec = { converted: 3, skippedBigger: 1, skippedUnsafe: 0, failed: 0, savedBytes: 34500000, at: '2026-11-05T10:00:00.000Z' };
    await mkdir(path.join(root, '.state', 'optimize'), { recursive: true });
    await writeFile(path.join(root, '.state', 'optimize', 'g__big.json'), JSON.stringify(rec));
    const r = await storageFor([{ key: 'g/big', game: 'g', slug: 'big' }, { key: 'g/small', game: 'g', slug: 'small' }], root);
    const big = r.maps.find((m) => m.key === 'g/big'), small = r.maps.find((m) => m.key === 'g/small');
    assert.equal(big.mediaSavedBytes, 34500000);
    assert.equal(big.convertedAt, rec.at);
    assert.equal(small.mediaSavedBytes, undefined);
    assert.equal(small.convertedAt, undefined);
    // The record is reporting, not measuring: totals stay the on-disk bytes.
    assert.deepEqual(r.totals, { tiles: 1010, media: 500, data: 0, all: 1510 });
  } finally { await cleanup(); }
});
