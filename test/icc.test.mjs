// Tests for lib/icc.mjs: ICC profile extraction from PNG/JPEG containers and
// the exact-shape recognition that gates the optimize ladder's strip route.
//
//   Run:  node --test test/icc.test.mjs
//
// Deps: none. node:test + node:assert/strict + node:zlib, all built in. No
// sharp -- recognition must be decidable from plain buffers, because that is
// exactly how the optimizer uses it.
//
// WHY THIS EXISTS
// The strip route hands the pin's ICC profile to the browser *absent*, so
// recognition must be refuse-by-default: only the one shape that was measured
// rendering-identical to untagged (src/probes/icc-canvas-equivalence.mjs,
// 2026-11-06: the CDN's 524-byte "c2" profile, Chrome canvas, mean delta 0,
// maxAbs 1) may be stripped; everything else falls through to the keep route.
// These tests pin the acceptance (the real fixture), the refusal edges
// (truncation, version, class, primaries, table drift, tag-set drift, the
// measured-unsafe gamma shape), and extraction on both containers including
// the malformed cases that must read as "unrecognized", never as a crash.
//
// FIXTURE PROVENANCE
// test/fixtures/icc/c2-srgb.icc is the profile extracted from pin 1011687 of
// castlevania-belmonts-curse/streets-of-paris (JPEG APP2 segment, bytes
// 38..562 of the mirrored file): 524 bytes, description "c2", sRGB primaries
// to 4 decimals, three byte-identical 26-entry TRC tables. It is CDN-mirrored
// functional data, re-fetchable with fetch-pin-images.mjs like the pins it
// rode in on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { extractIcc, recognizeIcc } from '../src/lib/icc.mjs';

const fixture = await readFile(path.join('test', 'fixtures', 'icc', 'c2-srgb.icc'));

// --- recognizeIcc: acceptance ---

test('recognizeIcc accepts the measured c2 shape', () => {
  const verdict = recognizeIcc(fixture);
  assert.deepEqual({ ok: verdict.ok, desc: verdict.desc, shape: verdict.shape }, { ok: true, desc: 'c2', shape: 'c2-srgb' });
});

// --- recognizeIcc: every refusal edge is a reason, never a throw ---

const refused = (bytes) => {
  const verdict = recognizeIcc(bytes);
  assert.equal(verdict.ok, false);
  assert.equal(typeof verdict.reason, 'string');
  return verdict.reason;
};

test('recognizeIcc refuses truncation and a wrong size field', () => {
  assert.match(refused(fixture.subarray(0, 100)), /shorter than/);
  const badSize = Buffer.from(fixture);
  badSize.writeUInt32BE(9999, 0);
  assert.match(refused(badSize), /size field/);
});

test('recognizeIcc refuses non-v2 versions and non-mntr classes', () => {
  const v3 = Buffer.from(fixture);
  v3[8] = 4;
  assert.match(refused(v3), /version 4\.x/);
  const scnr = Buffer.from(fixture);
  scnr.write('scnr', 12, 'latin1');
  assert.match(refused(scnr), /not the mntr\/RGB\/XYZ shape/);
});

test('recognizeIcc refuses drifted primaries and white point', () => {
  const shifted = Buffer.from(fixture);
  // rXYZ data starts at its tag offset + 8; nudge the first coordinate by
  // 0.01 (655.36 in s15Fixed16), ten times the epsilon.
  const count = shifted.readUInt32BE(128);
  for (let i = 0; i < count; i++) {
    const e = 132 + i * 12;
    if (shifted.toString('latin1', e, e + 4) === 'rXYZ') {
      const to = shifted.readUInt32BE(e + 4);
      shifted.writeInt32BE(shifted.readInt32BE(to + 8) + 656, to + 8);
    }
  }
  assert.match(refused(shifted), /rXYZ primaries are not sRGB/);
});

test('recognizeIcc refuses a TRC table entry drifting past +-2', () => {
  const drifted = Buffer.from(fixture);
  const count = drifted.readUInt32BE(128);
  for (let i = 0; i < count; i++) {
    const e = 132 + i * 12;
    if (drifted.toString('latin1', e, e + 4) === 'rTRC') {
      const to = drifted.readUInt32BE(e + 4);
      drifted.writeUInt16BE(drifted.readUInt16BE(to + 12 + 2 * 3) + 10, to + 12 + 2 * 3);
    }
  }
  assert.match(refused(drifted), /TRC table entry 3/);
});

test('recognizeIcc refuses the measured-unsafe pure-gamma shape', () => {
  // The exact mutation the canvas probe measured at mean +48 levels off
  // untagged: TRC curv rewritten to count 0 with gamma 2.2. Never strip it.
  const gamma = Buffer.from(fixture);
  const count = gamma.readUInt32BE(128);
  for (let i = 0; i < count; i++) {
    const e = 132 + i * 12;
    const sig = gamma.toString('latin1', e, e + 4);
    if (sig === 'rTRC' || sig === 'gTRC' || sig === 'bTRC') {
      const to = gamma.readUInt32BE(e + 4);
      gamma.writeUInt32BE(0, to + 8);
      gamma[to + 12] = 0x02;
      gamma[to + 13] = 0x33;
    }
  }
  assert.match(refused(gamma), /not a 26-entry curv table/);
});

test('recognizeIcc refuses a changed tag set and a diverging third TRC', () => {
  const renamed = Buffer.from(fixture);
  const count = renamed.readUInt32BE(128);
  for (let i = 0; i < count; i++) {
    const e = 132 + i * 12;
    if (renamed.toString('latin1', e, e + 4) === 'cprt') renamed.write('xprt', e, 'latin1');
  }
  assert.match(refused(renamed), /not exactly the proven c2 set/);
  // The fixture shares one 64-byte TRC region across all three tags (the
  // 524-byte profile cannot fit three), so a per-channel divergence needs a
  // synthetic: clone rTRC's bytes into a new region, point bTRC at it with
  // one entry flipped, and extend the profile size field to match.
  const diverged = Buffer.alloc(fixture.length + 64);
  fixture.copy(diverged);
  let rtrc = null, btrc = null;
  for (let i = 0; i < count; i++) {
    const e = 132 + i * 12;
    const name = diverged.toString('latin1', e, e + 4);
    if (name === 'rTRC') rtrc = { e, to: diverged.readUInt32BE(e + 4) };
    if (name === 'bTRC') btrc = { e, to: diverged.readUInt32BE(e + 4) };
  }
  const newTo = fixture.length;
  diverged.subarray(rtrc.to, rtrc.to + 64).copy(diverged, newTo);
  diverged.writeUInt16BE(diverged.readUInt16BE(newTo + 12) ^ 0xff, newTo + 12);
  diverged.writeUInt32BE(newTo, btrc.e + 4);
  diverged.writeUInt32BE(diverged.length, 0);
  assert.match(refused(diverged), /bTRC differs from rTRC/);
});

// --- extractIcc: containers ---

const pngChunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  // The extractor reads chunk boundaries, not CRCs, so the CRC field can be
  // zeros here; a real PNG's CRC correctness is sharp/CDN's problem.
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
};

const buildPng = (profileBytes) => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pngChunk('IHDR', Buffer.alloc(13)),
  profileBytes
    ? pngChunk('iCCP', Buffer.concat([Buffer.from('c2\0', 'latin1'), Buffer.from([0]), deflateSync(profileBytes)]))
    : null,
  pngChunk('IEND', Buffer.alloc(0)),
].filter(Boolean));

const app2 = (idx, total, data) => {
  const payload = Buffer.concat([Buffer.from('ICC_PROFILE\0', 'latin1'), Buffer.from([idx, total]), data]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xe2]), len, payload]);
};
const buildJpeg = (segments) =>
  Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, Buffer.from([0xff, 0xda, 0x00, 0x02])]);

test('extractIcc reads a PNG iCCP chunk (name + method + deflate stream)', () => {
  const got = extractIcc(buildPng(fixture));
  assert.equal(got.container, 'png');
  assert.ok(got.bytes.equals(fixture));
});

test('extractIcc reads single- and multi-chunk JPEG APP2 profiles', () => {
  const single = extractIcc(buildJpeg([app2(1, 1, fixture)]));
  assert.equal(single.container, 'jpeg');
  assert.ok(single.bytes.equals(fixture));
  const half = Math.floor(fixture.length / 2);
  const split = extractIcc(buildJpeg([app2(1, 2, fixture.subarray(0, half)), app2(2, 2, fixture.subarray(half))]));
  assert.ok(split.bytes.equals(fixture));
});

test('extractIcc returns null, not a throw, for every malformed case', () => {
  assert.equal(extractIcc(buildPng(null)), null); // PNG without iCCP
  const two = Buffer.concat([buildPng(fixture).subarray(0, -12), pngChunk('iCCP', Buffer.concat([Buffer.from('x\0', 'latin1'), Buffer.from([0]), deflateSync(fixture)])), pngChunk('IEND', Buffer.alloc(0))]);
  assert.equal(extractIcc(two), null); // two iCCP chunks: invalid, fail to keep route
  const half = Math.floor(fixture.length / 2);
  assert.equal(extractIcc(buildJpeg([app2(1, 2, fixture.subarray(0, half))])), null); // chunk 2 missing
  assert.equal(extractIcc(buildJpeg([app2(1, 2, fixture.subarray(0, half)), app2(1, 2, fixture.subarray(half))])), null); // duplicated chunk
  assert.equal(extractIcc(buildJpeg([app2(1, 1, fixture.subarray(0, half)), app2(2, 2, fixture.subarray(half))])), null); // totals disagree
  assert.equal(extractIcc(buildJpeg([])), null); // no profile at all
  assert.equal(extractIcc(Buffer.from('GIF89a-much-shorter-than-a-header', 'latin1')), null); // unknown container
  assert.equal(extractIcc(Buffer.alloc(0)), null); // nothing in, null out
});

test('extractIcc tolerates JPEG filler and standalone markers during the walk', () => {
  const filler = Buffer.concat([
    Buffer.from([0xff, 0xff, 0xff, 0xd0, 0xff, 0x01]), // fill bytes + RST/TEM stand-alones
    app2(1, 1, fixture),
  ]);
  const got = extractIcc(buildJpeg([filler]));
  assert.ok(got.bytes.equals(fixture));
});
