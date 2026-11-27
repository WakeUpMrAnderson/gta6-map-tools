// Tests for lib/size.mjs -- the exact-or-nothing size index (BACKLOG section 4).
//
//   Run:  node --test test/size-index.test.mjs
//
// Deps: none. node:test + node:assert/strict, both built in. No network, no
// fixtures on disk except a temp-dir index file.
//
// WHY THIS EXISTS
// The per-location estimate this module replaces missed by 9-12x (Caribbean
// Sea 12.5 MB estimated vs 110.5 MiB actual; Kiyomizu-dera 8.25 MB vs 93.0
// MiB) because media bytes per location are statistically unpredictable across
// games (43 KB/loc on hollow-knight vs 350-450 KB/loc on photo-realistic maps).
// The whole point of lib/size.mjs is two rules that must never regress:
//   1. indexTotal is exact arithmetic -- tilesBytes + mediaBytes + the data
//      allowance -- with no fudge factor that could quietly absorb an error.
//   2. catalogSize shows a number ONLY for a complete census entry; an
//      incomplete media census means null, never a partial guess.
// Pure decision logic, so pure tests pin it: no CDN, no registry, no disk
// layout needed beyond one temp file.
//
// The lib/http.mjs census policy (resilientFetch/headSize) is tested here too,
// fully offline, by injecting a fake fetch. The network is UNRELIABLE and the
// rules are load-bearing: Node fetch has no default timeout (a bare fetch can
// hang the whole census), 403/404 are S3 AccessDenied for an absent key and
// must NEVER be retried, and 5xx/network errors retry up to 3 attempts (1s/2s/4s
// backoff) before the 1%-error rule decides the run fails honestly rather than
// write a wrong total. A regression in any of these either wedges a gate on a
// hung request or quietly counts absent tiles as bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DATA_ALLOWANCE, indexTotal, catalogSize, loadIndex, saveIndex, mediaUrlsOf } from '../src/lib/size.mjs';
import { headSize, resilientFetch } from '../src/lib/http.mjs';

// A Response-like object without touching the network. Real Response works
// too, but this keeps the tests honest about what headSize actually reads:
// status and the content-length header.
function res(status, headers = {}) {
  return { status, headers: { get: (n) => headers[n.toLowerCase()] ?? null } };
}

// Backoff collapsed to ~0: the policy under test is attempt-counting and
// classification, not the 1s/2s/4s wall-clock waits (which are also why these
// tests must inject the waits -- three real 4s waits would slow the suite).
const FAST = { backoffMs: [1, 1] };

test('indexTotal is exact arithmetic: tiles + media + the hardcoded allowance', () => {
  const entry = { tilesBytes: 1_000_000, mediaBytes: 500_000 };
  assert.equal(indexTotal(entry), 1_500_000 + DATA_ALLOWANCE);
});

test('DATA_ALLOWANCE is the measured median (233,495), not a round guess', () => {
  // Measured 2026-10-23 on the four mirrored maps (data + viewer dirs):
  // hallownest 1,460,337; caribbean-sea 233,495; kiyomizu-dera 192,702;
  // kyoto-imperial-palace 110,195 -> median (upper of four) 233,495.
  assert.equal(DATA_ALLOWANCE, 233_495);
});

test('catalogSize decision table: null entry -> null', () => {
  assert.equal(catalogSize(null), null);
  assert.equal(catalogSize(undefined), null);
});

test('catalogSize decision table: incomplete entry -> null, never a partial guess', () => {
  const entry = { tilesBytes: 1_000_000, mediaBytes: null, complete: false };
  assert.equal(catalogSize(entry), null);
});

test('catalogSize decision table: complete entry -> the exact index total', () => {
  const entry = { tilesBytes: 1_000_000, mediaBytes: 500_000, complete: true };
  assert.equal(catalogSize(entry), 1_500_000 + DATA_ALLOWANCE);
});

test('save/load round-trip merges: a second entry keeps the first', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'size-index-'));
  try {
    const file = path.join(dir, 'size-index.json');
    const a = { tilesBytes: 1, mediaBytes: 2, complete: true, countedAt: '2026-10-23T00:00:00.000Z' };
    const b = { tilesBytes: 3, mediaBytes: 4, complete: false, countedAt: '2026-10-23T00:00:01.000Z' };

    await saveIndex({ 'game/a': a }, file);
    const first = await loadIndex(file);
    assert.deepEqual(first, { 'game/a': a });

    first['game/b'] = b;
    await saveIndex(first, file);

    const both = await loadIndex(file);
    assert.deepEqual(both, { 'game/a': a, 'game/b': b });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadIndex on a missing file returns an empty index, so the first census run works', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'size-index-'));
  try {
    assert.deepEqual(await loadIndex(path.join(dir, 'nope.json')), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadIndex on a corrupt index REJECTS instead of reading as empty', async () => {
  // census-size.mjs does load -> assign one key -> save. If corruption read as
  // {}, the next census run would rewrite the file with only its own key and
  // permanently wipe every other map's measured entry (each a ~3 min live
  // census). Failing loudly means the run writes nothing.
  const dir = await mkdtemp(path.join(tmpdir(), 'size-index-'));
  try {
    const file = path.join(dir, 'size-index.json');
    await writeFile(file, '{"onimusha-way-of-the-sword/kyoto-imperial-palace": {"tilesB'); // truncated mid-write
    await assert.rejects(loadIndex(file), SyntaxError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('saveIndex leaves no temp file behind and the rename lands the content', async () => {
  // saveIndex writes to <file>.<pid>.part then renames (lib/atomic.mjs), so a
  // census killed mid-write cannot leave truncated JSON at the real path. The
  // flip side to pin: no stray .part surviving a normal run (it would litter
  // out/viewer/ and risk a stale rename over a later good write).
  const dir = await mkdtemp(path.join(tmpdir(), 'size-index-'));
  try {
    const file = path.join(dir, 'size-index.json');
    await saveIndex({ 'game/a': { complete: true } }, file);
    const leftovers = (await readdir(dir)).filter((f) => f.includes('.part'));
    assert.deepEqual(leftovers, []);
    assert.deepEqual(await loadIndex(file), { 'game/a': { complete: true } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- mediaUrlsOf: the payload-shape guard behind the exact-or-nothing rule ---

test('mediaUrlsOf: a payload without an array locations is unusable (null), never []', () => {
  // A 200-but-wrong-shape body (the WAF can serve HTML with a 200) or a
  // --media-file saved for the wrong map must not read as "zero media": [] would
  // sum to mediaBytes=0 and present a tiles-only total as exact. Null sends the
  // census down the mediaBytes:null / complete:false path instead.
  assert.equal(mediaUrlsOf(null), null);
  assert.equal(mediaUrlsOf(undefined), null);
  assert.equal(mediaUrlsOf({}), null);
  assert.equal(mediaUrlsOf({ locations: 'not an array' }), null);
  assert.equal(mediaUrlsOf({ locations: { id: 1 } }), null);
});

test('mediaUrlsOf: a usable payload yields the http URLs; zero media is a real []', () => {
  const payload = {
    locations: [
      { media: [{ url: 'https://media.mapgenie.io/storage/media/a.png' }] },
      { media: [] },               // location without media: contributes nothing
      { media: [{ url: 'ftp://nope' }] }, // non-http URL: filtered out
      {},                          // no media field at all
      { media: [{ url: 'https://media.mapgenie.io/storage/media/b.png' }] },
    ],
  };
  assert.deepEqual(mediaUrlsOf(payload), [
    'https://media.mapgenie.io/storage/media/a.png',
    'https://media.mapgenie.io/storage/media/b.png',
  ]);
  // An empty locations array is a REAL zero (shape is valid, map has no media)
  // -- a different thing from an unusable payload, and it may complete a census.
  assert.deepEqual(mediaUrlsOf({ locations: [] }), []);
});

// --- resilientFetch/headSize policy (lib/http.mjs), driven by a fake fetch ---

test('resilientFetch retries a network error and succeeds: 3 attempts, then a size', async () => {
  // Stands in for a timeout/dropped connection (any thrown error): the census
  // must absorb two blips and still land the third attempt.
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls < 3) throw new Error('aborted');
    return res(200, { 'content-length': '1234' });
  };
  const r = await headSize('https://cdn/tile.jpg', { fetchImpl, ...FAST });
  assert.equal(calls, 3);
  assert.deepEqual(r, { kind: 'size', bytes: 1234 });
});

test('403 is classified absent and NOT retried: one attempt, zero more', async () => {
  // S3 AccessDenied means the key does not exist. Retrying it would waste ~3
  // requests per absent tile on every run (~34 HEAD/s of budget), and treating
  // it as a block is the exact misreading the 403-is-a-key-not-a-block rule
  // exists to prevent.
  let calls = 0;
  const fetchImpl = async () => { calls++; return res(403); };
  const r = await headSize('https://cdn/tile.jpg', { fetchImpl, ...FAST });
  assert.equal(calls, 1);
  assert.deepEqual(r, { kind: 'absent' });
});

test('404 is classified absent too, also without a retry', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return res(404); };
  const r = await headSize('https://cdn/tile.jpg', { fetchImpl, ...FAST });
  assert.equal(calls, 1);
  assert.deepEqual(r, { kind: 'absent' });
});

test('a 503 is retried to the attempt limit, then counted as an error', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return res(503); };
  const r = await headSize('https://cdn/tile.jpg', { fetchImpl, ...FAST });
  assert.equal(calls, 3); // default attempts = 3
  assert.deepEqual(r, { kind: 'error' });
});

test('a 200 without Content-Length is an error: it cannot produce an exact total', async () => {
  // The exact-or-nothing rule: a size we cannot verify byte-for-byte is not a
  // size, so it must fall into the error bucket (and trip the >1% abort) rather
  // than quietly contribute a guessed 0.
  const fetchImpl = async () => res(200, {});
  const r = await headSize('https://cdn/tile.jpg', { fetchImpl, ...FAST });
  assert.deepEqual(r, { kind: 'error' });
});

test('resilientFetch throws after every attempt fails on network errors (no unbounded loop)', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('ECONNRESET'); };
  await assert.rejects(
    resilientFetch('https://cdn/tile.jpg', { fetchImpl, ...FAST }),
    /ECONNRESET/
  );
  assert.equal(calls, 3);
});
