// The registry regeneration tool (src/pipeline/regenerate-registry.mjs):
// the pure parts, against tmpdir fixture trees. The two behaviors that guard
// the "never write a knowingly unverified entry" rule -- a hand-written MAPS
// key absent from the previous generated file is never rebuilt, and a
// manifest/payload that disagree on rect or tileSets is skipped -- are pinned
// here. Hermetic on purpose: the test never imports maps.mjs or reads the
// real registry, so it passes with or without the gitignored file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rebuildAll } from '../src/pipeline/regenerate-registry.mjs';

// One agreeing manifest/payload pair, with overrides for the disagreement
// cases. Field names are the real ones (out/manifests/*.json, overlay.json).
function fixturePair() {
  const rect = { minX: 10, maxX: 20, minY: 30, maxY: 40 };
  return {
    manifest: { page: 'https://mapgenie.io/g/s', mapId: 7, rect, tileSets: ['a-v1', 'b-v1'] },
    payload: { title: 'S', zoomMin: 8, zoomMax: 14, zUsable: 12, axis: 'yx', rect, tileSets: ['a-v1', 'b-v1'] },
  };
}

function withFixtures(keys, fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'mg-regen-'));
  try {
    for (const [slug, pair] of Object.entries(keys)) {
      mkdirSync(path.join(root, 'manifests', 'game'), { recursive: true });
      mkdirSync(path.join(root, 'overlays', 'game', slug), { recursive: true });
      writeFileSync(path.join(root, 'manifests', 'game', `${slug}.json`), JSON.stringify(pair.manifest));
      writeFileSync(path.join(root, 'overlays', 'game', slug, 'overlay.json'), JSON.stringify(pair.payload));
    }
    return fn({
      manifestsRoot: path.join(root, 'manifests'),
      overlaysRoot: path.join(root, 'overlays'),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('exclusion rule: a key in the previous generated file is rebuildable, a MAPS key absent from it is not', () => {
  withFixtures({ 'fresh': fixturePair(), 'manual': fixturePair(), 'was-generated': fixturePair() }, (roots) => {
    const { entries, skipped } = rebuildAll({
      ...roots,
      // manual and was-generated both sit in MAPS; only was-generated is in
      // the previous generated file, so only it may be rebuilt.
      mapsKeys: ['game/manual', 'game/was-generated'],
      prev: { 'game/was-generated': fixturePair().manifest },
    });
    assert.deepEqual(Object.keys(entries).sort(), ['game/fresh', 'game/was-generated']);
    assert.deepEqual(skipped, [{
      key: 'game/manual',
      reason: 'hand-written in MAPS and absent from the previous generated file -- human entry is authoritative',
    }]);
  });
});

test('agreeing manifest and payload rebuild the registry entry', () => {
  withFixtures({ 's': fixturePair() }, (roots) => {
    const { entries, skipped } = rebuildAll({ ...roots, mapsKeys: [], prev: {} });
    assert.deepEqual(skipped, []);
    // Field names and order match the entry shape serve.mjs wrote and
    // measure.mjs prints.
    assert.deepEqual(entries, {
      'game/s': {
        id: 7,
        game: 'game',
        slug: 's',
        title: 'S',
        pageUrl: 'https://mapgenie.io/g/s',
        tilePath: 'game/s',
        tileSets: ['a-v1', 'b-v1'],
        axis: 'yx',
        zoomMin: 8,
        zoomMax: 14,
        zUsable: 12,
        rect: { minX: 10, maxX: 20, minY: 30, maxY: 40 },
      },
    });
  });
});

test('a manifest/payload disagreement is skipped, never guessed', () => {
  const rectSkip = fixturePair();
  rectSkip.payload.rect = { minX: 10, maxX: 21, minY: 30, maxY: 40 };
  const setsSkip = fixturePair();
  setsSkip.payload.tileSets = ['a-v1', 'c-v1'];
  withFixtures({ 'rect-clash': rectSkip, 'sets-clash': setsSkip, 'ok': fixturePair() }, (roots) => {
    const { entries, skipped } = rebuildAll({ ...roots, mapsKeys: [], prev: {} });
    assert.deepEqual(Object.keys(entries), ['game/ok']);
    assert.deepEqual(
      skipped.map((s) => [s.key, s.reason.startsWith('rect disagrees'), s.reason.startsWith('tileSets disagree')]),
      [['game/rect-clash', true, false], ['game/sets-clash', false, true]],
    );
  });
});
