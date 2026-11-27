// Tests for lib/images.mjs (BACKLOG 6): the name/stat-based planning half of
// optimize-images.mjs and its conversionAction() ladder gate.
//
//   Run:  node --test test/optimize-images.test.mjs
//
// Deps: none. node:test + node:assert/strict, both built in. No sharp and no
// CLI import -- sharp is the repo's one sanctioned dependency and must not
// leak into the ~200 ms suite, and the CLI is exercised by the orchestrator,
// not here. Fixtures are real directories under os.tmpdir() holding identical
// 4-byte files: the planning is name/stat-based, so file contents are
// irrelevant and only the layout matters.
//
// WHY THIS EXISTS
// optimize-images.mjs deletes converted originals, so the plan it acts on has
// to be a spec, not a side effect. These tests pin the walk's layout rules --
// exactly <game>/<slug>/<id>.<ext>, .bin and stray files ignored, a missing
// media root an empty result rather than a throw -- and planConversion's
// three-way split: a sibling .webp makes a source alreadyDone and never a
// target, and the same input plans identically twice, because a converter
// that deletes files must not re-decide on a whim. conversionAction() is the
// ladder's route selector in front of the encoder: the two unfixable
// refusals, the strip route for untagged and recognized-sRGB sources, and
// the keep route for everything else, are pinned here so a source that would
// come out silently wrong (rotated, recoloured) never converts and an
// unrecognized profile is preserved rather than stripped. The pixel
// round-trip's drift statistic is pinned to separate symmetric noise from a
// systematic colour shift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { channelMeanSignedError, conversionAction, listImages, planConversion, recordWorthWriting } from '../src/lib/images.mjs';

const tempDir = async () => mkdtemp(path.join(tmpdir(), 'optimize-images-'));

// Layout helper: rels are '<game>/<slug>/<file>' paths under root. Every
// fixture file is the same 4 bytes -- contents are irrelevant to planning.
async function layOut(root, rels) {
  for (const rel of rels) {
    const abs = path.join(root, ...rel.split('/'));
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, Buffer.alloc(4));
  }
}

// --- listImages ---

test('listImages walks exactly two levels, groups by game/slug and ignores .bin and strays', async () => {
  const root = await tempDir();
  try {
    await layOut(root, [
      'g1/m1/101.png',
      'g1/m1/102.jpg',
      'g1/m2/201.jpeg',
      'g2/m3/301.webp',
      'g1/m1/102.bin', // .bin pin (CDN URL without extension): not an image
      'g1/stray.png', // a file directly under <game>/: not a slug dir, ignored
      'top-note.txt', // a file directly under the root: ignored
    ]);
    await mkdir(path.join(root, 'g2', 'm4'), { recursive: true }); // empty slug dir: no entries
    const entries = await listImages(root);
    assert.equal(entries.length, 4);
    assert.deepEqual(
      entries.map((e) => `${e.game}/${e.slug}/${e.id}.${e.ext}`),
      ['g1/m1/101.png', 'g1/m1/102.jpg', 'g1/m2/201.jpeg', 'g2/m3/301.webp']
    );
    // The .bin sits beside 102.jpg and must not have become a target of any kind.
    assert.ok(entries.every((e) => e.ext !== 'bin'));
    // Every entry carries the full shape, with a real stat behind size.
    for (const e of entries) {
      assert.equal(typeof e.id, 'string');
      assert.equal(typeof e.size, 'number');
      assert.ok(path.isAbsolute(e.absPath));
      assert.equal(e.size, 4);
    }
    assert.deepEqual(
      new Set(entries.map((e) => e.absPath)),
      new Set([
        path.join(root, 'g1', 'm1', '101.png'),
        path.join(root, 'g1', 'm1', '102.jpg'),
        path.join(root, 'g1', 'm2', '201.jpeg'),
        path.join(root, 'g2', 'm3', '301.webp'),
      ])
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('listImages: a missing media root is an empty result, not a throw', async () => {
  const root = await tempDir();
  try {
    assert.deepEqual(await listImages(path.join(root, 'does-not-exist')), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('listImages: extensions normalise to lowercase; extension-less and dot files are skipped', async () => {
  const root = await tempDir();
  try {
    await layOut(root, ['g/m/1.PNG', 'g/m/noext', 'g/m/.hidden']);
    const entries = await listImages(root);
    assert.equal(entries.length, 1);
    assert.deepEqual({ id: entries[0].id, ext: entries[0].ext }, { id: '1', ext: 'png' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- planConversion ---

test('planConversion: a sibling .webp marks the source alreadyDone; others are targets; .webp is its own class', () => {
  const entries = [
    { game: 'g', slug: 'm', id: '101', ext: 'png', absPath: '/x/g/m/101.png', size: 10 },
    { game: 'g', slug: 'm', id: '101', ext: 'webp', absPath: '/x/g/m/101.webp', size: 3 },
    { game: 'g', slug: 'm', id: '102', ext: 'jpg', absPath: '/x/g/m/102.jpg', size: 10 },
    { game: 'g', slug: 'm', id: '103', ext: 'webp', absPath: '/x/g/m/103.webp', size: 3 },
  ];
  const { targets, alreadyDone, webpSources } = planConversion(entries);
  assert.deepEqual(targets.map((e) => e.absPath), ['/x/g/m/102.jpg']);
  assert.deepEqual(alreadyDone.map((e) => e.absPath), ['/x/g/m/101.png']);
  assert.deepEqual(webpSources.map((e) => e.absPath), ['/x/g/m/101.webp', '/x/g/m/103.webp']);
});

test('planConversion: the sibling match is per map, not global on the id', () => {
  // 101.webp in map b does not spare 101.png in map a.
  const entries = [
    { game: 'g', slug: 'a', id: '101', ext: 'png', absPath: '/x/g/a/101.png', size: 10 },
    { game: 'g', slug: 'b', id: '101', ext: 'webp', absPath: '/x/g/b/101.webp', size: 3 },
  ];
  const { targets, alreadyDone } = planConversion(entries);
  assert.equal(targets.length, 1);
  assert.equal(alreadyDone.length, 0);
});

test('planConversion is deterministic: a second call returns the same result and mutates nothing', () => {
  const entries = [
    { game: 'g', slug: 'm', id: '101', ext: 'png', absPath: '/x/g/m/101.png', size: 10 },
    { game: 'g', slug: 'm', id: '101', ext: 'webp', absPath: '/x/g/m/101.webp', size: 3 },
    { game: 'g', slug: 'm', id: '102', ext: 'png', absPath: '/x/g/m/102.png', size: 10 },
  ];
  const before = structuredClone(entries);
  const first = planConversion(entries);
  const second = planConversion(entries);
  assert.deepEqual(first, second);
  assert.deepEqual(entries, before); // the input array is never touched
});

test('planConversion: nothing in, nothing out', () => {
  assert.deepEqual(planConversion([]), { targets: [], alreadyDone: [], webpSources: [] });
});

// --- the two work together on real directories ---

test('listImages output feeds planConversion directly: converted sibling logic on disk', async () => {
  const root = await tempDir();
  try {
    await layOut(root, [
      'g/m/101.png',
      'g/m/101.webp', // already converted
      'g/m/102.png', // still a target
    ]);
    const { targets, alreadyDone, webpSources } = planConversion(await listImages(root));
    assert.deepEqual(targets.map((e) => e.absPath), [path.join(root, 'g', 'm', '102.png')]);
    assert.deepEqual(alreadyDone.map((e) => e.absPath), [path.join(root, 'g', 'm', '101.png')]);
    assert.deepEqual(webpSources.map((e) => e.absPath), [path.join(root, 'g', 'm', '101.webp')]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- conversionAction ---

test('conversionAction: absent orientation/profile read as safe; the unfixable corruptions refuse', () => {
  // The shape sharp reports for a clean source: no EXIF orientation tag and
  // no profile are omitted fields, only space is guaranteed present.
  assert.deepEqual(conversionAction({ space: 'srgb' }), { action: 'strip' });
  assert.deepEqual(conversionAction({ orientation: 1, hasProfile: false, space: 'srgb' }), { action: 'strip' });
  // An EXIF orientation the browser honours (6 = rotate 90 degrees) but webp
  // strips: refuse.
  assert.deepEqual(conversionAction({ space: 'srgb', orientation: 6 }), { action: 'refuse', reason: 'EXIF orientation 6' });
  // A non-sRGB colour space: refuse even when a profile exists -- CMYK
  // through sharp's keepIccProfile path is documented-buggy (lovell/sharp
  // #3906), so the keep route must never see it.
  assert.deepEqual(conversionAction({ hasProfile: true, space: 'cmyk' }), { action: 'refuse', reason: 'colour space cmyk' });
  // Absence is only the safe default for orientation and profile; with no
  // space at all the pixels are not provably sRGB, so refuse.
  assert.deepEqual(conversionAction({}), { action: 'refuse', reason: 'colour space (unknown)' });
});

test('conversionAction: recognized profiles strip, unrecognized profiles keep their tag', () => {
  // lib/icc.mjs said yes: the measured c2 shape, safe to strip.
  assert.deepEqual(conversionAction({ hasProfile: true, space: 'srgb' }, true), { action: 'strip' });
  // Anything else -- Display-P3, vendor curves, an unparseable container --
  // takes the keep route: sharp transforms no pixels and copies the profile
  // byte-identically, so the browser interprets the webp exactly as it
  // interpreted the source. Preserving beats proving.
  assert.deepEqual(conversionAction({ hasProfile: true, space: 'srgb' }, false), { action: 'keep' });
  // The verdict is ignored when there is no profile to recognize.
  assert.deepEqual(conversionAction({ hasProfile: false, space: 'srgb' }, false), { action: 'strip' });
});

// --- channelMeanSignedError ---

test('channelMeanSignedError: symmetric lossy noise reads ~0; a systematic shift shows its channel', () => {
  const buf = (vals) => Buffer.from(vals);
  const a = buf([10, 20, 30, 40, 50, 60]);
  assert.deepEqual(channelMeanSignedError(a, a), [0, 0, 0]);
  // Pure quantization noise: symmetric around zero, mean stays 0.
  const noisy = buf([11, 19, 31, 39, 51, 59]);
  assert.deepEqual(channelMeanSignedError(a, noisy), [0, 0, 0]);
  // A systematic +2 on red (what an unwanted colour transform looks like):
  // the signed mean catches it exactly.
  const shifted = buf([12, 20, 30, 42, 50, 60]);
  assert.deepEqual(channelMeanSignedError(a, shifted), [2, 0, 0]);
});

test('channelMeanSignedError: honours the channel count and refuses mismatched buffers', () => {
  const rgba = Buffer.from([10, 20, 30, 255, 40, 50, 60, 255]);
  const rgba2 = Buffer.from([11, 20, 30, 255, 41, 50, 60, 255]);
  assert.deepEqual(channelMeanSignedError(rgba, rgba2, 4), [1, 0, 0, 0]);
  assert.equal(channelMeanSignedError(Buffer.alloc(6), Buffer.alloc(8)), null);
  assert.equal(channelMeanSignedError(Buffer.alloc(7), Buffer.alloc(7)), null); // not a whole pixel
});

// --- recordWorthWriting ---

test('recordWorthWriting: a no-op run preserves the prior record; any activity writes', () => {
  // The fully-converted castlevania state: nothing to do, nothing refused.
  // Writing the record here would zero the drawer's savedBytes (341 MB).
  assert.equal(recordWorthWriting({ converted: 0, skippedBigger: 0, skippedUnsafe: 0, failed: 0 }), false);
  // Every counter that means "the run touched a decision" writes.
  assert.equal(recordWorthWriting({ converted: 3, skippedBigger: 0, skippedUnsafe: 0, failed: 0 }), true);
  assert.equal(recordWorthWriting({ converted: 0, skippedBigger: 1, skippedUnsafe: 0, failed: 0 }), true);
  assert.equal(recordWorthWriting({ converted: 0, skippedBigger: 0, skippedUnsafe: 2, failed: 0 }), true);
  assert.equal(recordWorthWriting({ converted: 0, skippedBigger: 0, skippedUnsafe: 0, failed: 1 }), true);
});
