// Tests for lib/atomic.mjs and the disk-trust half of lib/tiles.mjs (BACKLOG 3).
//
//   Run:  node --test test/atomic-verify.test.mjs
//
// Deps: none. node:test + node:assert/strict, both built in. No network;
// fixtures live in os.tmpdir() and are removed after each test.
//
// WHY THIS EXISTS
// BACKLOG 3's defect was that an interrupted save was permanent: the resume
// gates trusted whatever bytes sat at the path, so a truncated or zero-byte
// file from a killed run survived every later re-run. The tile half (SOI+EOI
// gate, verifyDisk rejection) predates these tests; what they pin is the
// remaining half plus the one case the EOI check cannot see:
//   1. writeFileAtomic -- every pin/data/manifest write must be a temp
//      sibling + rename, so truncation-at-write is impossible by construction
//      (the tile download in downloadPlan already wrote that way).
//   2. onDiskComplete with an expectedSize -- a complete JPEG with the wrong
//      byte count is a wrong file, not a whole one; the stat is already read,
//      so the check is one comparison.
//   3. verifyDisk's sizeMismatch bucket -- complete-JPEG-wrong-size is a
//      different defect from corrupt (not a complete JPEG): the operator
//      response differs (disk rot vs replaced content), so it must land in
//      its own bucket, never be silently counted as present.
//   4. downloadPlan hands fetch an AbortSignal.timeout -- Node's fetch has no
//      default timeout, so a bare fetch lets one dead connection stall a
//      pmap worker forever: no retry, no failure line, a frozen hub job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../src/lib/atomic.mjs';
import { downloadPlan, onDiskComplete, verifyDisk } from '../src/lib/tiles.mjs';

// A minimal complete JPEG: SOI (FF D8), two filler bytes, EOI (FF D9). The
// gate reads only the 2-byte head and tail, so 6 bytes is a whole file to it.
const JPEG = Buffer.from([0xff, 0xd8, 0x00, 0x00, 0xff, 0xd9]);

const tempDir = async () => mkdtemp(path.join(tmpdir(), 'atomic-verify-'));

// --- writeFileAtomic ---

test('writeFileAtomic: content lands at dest and no .part is left behind', async () => {
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'file.json');
    await writeFileAtomic(dest, Buffer.from('{"ok":true}'));
    const names = await readdir(dir);
    assert.deepEqual(names, ['file.json']); // no dest.pid.part leftover
    const back = await readFile(dest);
    assert.equal(back.toString(), '{"ok":true}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomic overwrites an existing dest in place (rename is the commit)', async () => {
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'file.json');
    await writeFileAtomic(dest, Buffer.from('old'));
    await writeFileAtomic(dest, Buffer.from('new content'));
    const back = await readFile(dest);
    assert.equal(back.toString(), 'new content');
    assert.deepEqual(await readdir(dir), ['file.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- onDiskComplete ---

test('onDiskComplete: a missing file is not complete', async () => {
  const dir = await tempDir();
  try {
    assert.equal(await onDiskComplete(path.join(dir, 'nope.jpg')), false);
    assert.equal(await onDiskComplete(path.join(dir, 'nope.jpg'), 6), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('onDiskComplete without expectedSize: whole JPEG yes, truncated/zero-byte no', async () => {
  const dir = await tempDir();
  try {
    const whole = path.join(dir, 'whole.jpg');
    const truncated = path.join(dir, 'truncated.jpg'); // SOI kept, tail cut
    const zero = path.join(dir, 'zero.jpg');
    await writeFile(whole, JPEG);
    await writeFile(truncated, JPEG.subarray(0, 4)); // FF D8 00 00, no EOI
    await writeFile(zero, Buffer.alloc(0));
    assert.equal(await onDiskComplete(whole), true);
    assert.equal(await onDiskComplete(truncated), false);
    assert.equal(await onDiskComplete(zero), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('onDiskComplete with expectedSize: matching size passes, mismatch fails, no recorded size skips the check', async () => {
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'tile.jpg');
    await writeFile(dest, JPEG); // 6 bytes, a complete JPEG
    assert.equal(await onDiskComplete(dest, 6), true); // complete AND right size
    assert.equal(await onDiskComplete(dest, 9), false); // complete but WRONG size: refetch
    assert.equal(await onDiskComplete(dest, undefined), true); // no record -> no size check
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('onDiskComplete with expectedSize: a wrong-size file that is ALSO truncated fails either way', async () => {
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'tile.jpg');
    await writeFile(dest, JPEG.subarray(0, 3)); // FF D8 00 -- no EOI, 3 bytes
    assert.equal(await onDiskComplete(dest, 3), false); // right size, not a JPEG
    assert.equal(await onDiskComplete(dest, 6), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- verifyDisk: five fixtures, five verdicts ---

// Builds a plan-tree with one tile per failure mode. Remotes are flat here
// (verifyDisk joins outDir + job.remote); the real layout is nested, but the
// join is the only thing that touches it.
async function buildFixtureTree() {
  const dir = await tempDir();
  await mkdir(path.join(dir, 'a'), { recursive: true });
  const jobs = [
    { remote: 'a/good.jpg' },        // whole, recorded size matches -> present
    { remote: 'a/missing.jpg' },     // not on disk -> missing
    { remote: 'a/truncated.jpg' },   // SOI kept, tail cut -> corrupt
    { remote: 'a/zero.jpg' },        // zero bytes -> corrupt
    { remote: 'a/wrong-size.jpg' },  // complete JPEG, size +3 vs record -> sizeMismatch
  ];
  const sizes = {};
  await writeFile(path.join(dir, 'a', 'good.jpg'), JPEG);
  sizes['a/good.jpg'] = JPEG.length;
  await writeFile(path.join(dir, 'a', 'truncated.jpg'), JPEG.subarray(0, 4));
  sizes['a/truncated.jpg'] = JPEG.length;
  await writeFile(path.join(dir, 'a', 'zero.jpg'), Buffer.alloc(0));
  sizes['a/zero.jpg'] = 4;
  // Own bytes, 3 padding bytes inserted before a fresh trailing FF D9: still
  // a complete JPEG (head SOI, tail EOI) but 3 bytes over the recorded size --
  // exactly the case the EOI check alone cannot see.
  const padded = Buffer.concat([JPEG.subarray(0, JPEG.length - 2), Buffer.from([0x00, 0x00, 0x00, 0xff, 0xd9])]);
  await writeFile(path.join(dir, 'a', 'wrong-size.jpg'), padded);
  sizes['a/wrong-size.jpg'] = JPEG.length; // record says 6, disk says 9
  return { dir, jobs, sizes };
}

test('verifyDisk: each failure mode lands in exactly its own bucket (with recorded sizes)', async () => {
  const { dir, jobs, sizes } = await buildFixtureTree();
  try {
    const v = await verifyDisk(dir, jobs, { sizes });
    assert.equal(v.expected, 5);
    assert.equal(v.present, 1);
    assert.equal(v.missingCount, 1);
    assert.equal(v.corruptCount, 2); // truncated + zero-byte
    assert.equal(v.sizeMismatchCount, 1);
    assert.deepEqual(v.missing, ['a/missing.jpg']);
    assert.deepEqual(v.corrupt, ['a/truncated.jpg', 'a/zero.jpg']);
    assert.deepEqual(v.sizeMismatch, ['a/wrong-size.jpg']);
    // Only the present-and-whole file is recorded back into the manifest map.
    assert.deepEqual(v.sizes, { 'a/good.jpg': JPEG.length });
    assert.equal(v.bytes, JPEG.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifyDisk without recorded sizes: the wrong-size-but-complete tile counts as present', async () => {
  // No size info means no size checks (an old manifest is not an error): the
  // EOI check is all we have, so a complete JPEG is present until a run with
  // sizes records and later cross-checks it.
  const { dir, jobs } = await buildFixtureTree();
  try {
    const v = await verifyDisk(dir, jobs);
    assert.equal(v.present, 2); // good + wrong-size (complete JPEGs)
    assert.equal(v.corruptCount, 2);
    assert.equal(v.sizeMismatchCount, 0);
    assert.equal(v.missingCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifyDisk: an empty jobs plan verifies as 0/0 with nothing recorded', async () => {
  const dir = await tempDir();
  try {
    const v = await verifyDisk(dir, []);
    assert.deepEqual(
      { expected: v.expected, present: v.present, missingCount: v.missingCount, corruptCount: v.corruptCount, sizeMismatchCount: v.sizeMismatchCount },
      { expected: 0, present: 0, missingCount: 0, corruptCount: 0, sizeMismatchCount: 0 }
    );
    assert.deepEqual(v.sizes, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- downloadPlan: the fetch must carry a timeout ---

test('downloadPlan hands fetch an AbortSignal so a dead connection cannot stall the worker', async () => {
  const dir = await tempDir();
  const realFetch = globalThis.fetch;
  const inits = [];
  globalThis.fetch = async (url, init) => {
    inits.push(init);
    // 403-shaped: S3's definitive "key does not exist", so no tile file is
    // ever written and the run needs no network.
    return { status: 403, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  try {
    const r = await downloadPlan(dir, [{ remote: '1/0/0.jpg' }], { concurrency: 1 });
    assert.ok(inits.length >= 1, 'the fake fetch was called');
    for (const init of inits) {
      assert.ok(init.signal instanceof AbortSignal);
    }
    // The 403 body is consumed and nothing is written: no tile, no .part.
    assert.equal(r.saved, 0);
    assert.equal(r.bytes, 0);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
