// Tests for lib/http.mjs fetchPageWithRetry -- the 701-only retry loop for
// mapgenie.io page/API fetches.
//
//   Run:  node --test test/fetch-page.test.mjs
//
// WHY THIS EXISTS
// The WAF's HTTP 701 refusal is transient, not a verdict: measured
// 2026-11-05, the same Node client through the same proxy passed at 21:24 and
// ate three consecutive 701s over ~15s at ~22:00, with a real browser
// succeeding in between. The 701 body is 0 bytes and immediate, so a retry is
// cheap. Two rules must never regress:
//   1. The loop retries 701 ONLY and returns the final response WHATEVER it
//      is -- callers keep their own semantics (measure's WAF_HINT exit,
//      fetch-data's hint, pageTileSets' null fallback), so a helper that
//      threw or looped forever on a persistent 701 would change them.
//   2. It is for page/API origins only; the tile CDNs must never get it --
//      their 403 is S3 AccessDenied for a key that does not exist (definitive
//      absence), not a block.
// Driven fully offline by injecting a fake fetch, the same way
// test/size-index.test.mjs drives resilientFetch; the 20s/40s waits collapse
// to 1ms so the suite stays instant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPageWithRetry } from '../src/lib/http.mjs';
import { embeddedFramesToContract, extractIconManifestUrl, extractMarkerBase } from '../src/lib/scrape.mjs';

// A Response-like object without touching the network: the retry loop only
// reads .status.
const res = (status) => ({ status });

// Waits collapsed to ~0: the policy under test is the attempt count and the
// final-response contract, not the 20s/40s wall-clock backoff.
const FAST = { waits: [1, 1] };

test('701, 701, 200: two retries, then resolves the 200', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return res(calls < 3 ? 701 : 200); };
  const r = await fetchPageWithRetry('https://mapgenie.io/g/maps/s', { fetchImpl, ...FAST });
  assert.equal(calls, 3);
  assert.equal(r.status, 200);
});

test('701 x3: resolves the 701 response -- the caller decides, not the helper', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return res(701); };
  const r = await fetchPageWithRetry('https://mapgenie.io/g/maps/s', { fetchImpl, ...FAST });
  assert.equal(calls, 3); // default attempts = 3
  assert.equal(r.status, 701);
});

test('200 on the first try: pass-through, zero retries', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return res(200); };
  const r = await fetchPageWithRetry('https://mapgenie.io/g/maps/s', { fetchImpl, ...FAST });
  assert.equal(calls, 1);
  assert.equal(r.status, 200);
});

// The marker sprite base extractor (lib/scrape.mjs): the site moved the pin
// sprite to a same-origin path advertised in a page field (2026-11-17, the
// dots-pins regression) -- the page carries
// `"marker_sprite_url":"\/images\/games\/<game>\/markers@2x.png?v=4"` with
// ESCAPED slashes and NO media.mapgenie.io markers URL at all. The extractor
// returns the SAME-ORIGIN base from it (the fetch then 302s to
// the versioned media asset -- PBZ v21, onimusha v38, zelda unversioned --
// frame contract) -- no redirect dependence.
test('extractMarkerBase: the new same-origin marker_sprite_url field', () => {
  // The string below reproduces the REAL page bytes: the JSON escapes every
  // slash (\\ + / in the source = a literal \/ pair). The first draft of this
  // test used unescaped slashes and passed while the live run produced
  // "//images//games//..." -- unescaping with join('/') doubles every slash.
  const html = 'x"marker_sprite_url":"\\/images\\/games\\/zelda-tears-of-the-kingdom\\/markers@2x.png?v=4"y';
  assert.equal(extractMarkerBase(html), 'https://mapgenie.io/images/games/zelda-tears-of-the-kingdom');
});

test('extractMarkerBase: the old media.mapgenie.io form still wins when present', () => {
  const html = '"marker_sprite_url":"\/images\/games\/g\/markers@2x.png" and //media.mapgenie.io/v2/assets/prod/games/onimusha-way-of-the-sword/markers/v38/x';
  assert.equal(extractMarkerBase(html), 'https://media.mapgenie.io/v2/assets/prod/games/onimusha-way-of-the-sword/markers/v38');
});

test('extractMarkerBase: no marker reference at all -> null', () => {
  assert.equal(extractMarkerBase('<html>nothing here</html>'), null);
});

// The icon-set manifest fallback (BACKLOG 14, tier 2): the manifest declares
// the @2x atlas + the m.<slug>.<hash> marker frames; the converter halves by
// ratio into the viewer's old contract. Pinned against the REAL zelda-totk
// manifest values measured 2026-11-17.
test('extractIconManifestUrl: the escaped page field resolves to the media URL', () => {
  const html = '"icon_manifest_url":"https:\/\/media.mapgenie.io\/v2\/assets\/prod\/games\/zelda-tears-of-the-kingdom\/icon-set\/build\/v1\/manifest.json"';
  assert.equal(extractIconManifestUrl(html), 'https://media.mapgenie.io/v2/assets/prod/games/zelda-tears-of-the-kingdom/icon-set/build/v1/manifest.json');
  assert.equal(extractIconManifestUrl('<html/>'), null);
});

test('embeddedFramesToContract: the measured manifest frame halves by ratio', () => {
  const frames = { 'm.area.8853dd94': { x: 264, y: 768, w: 66, h: 88, ratio: 2, anchor: 'bottom' } };
  assert.deepEqual(embeddedFramesToContract(frames), { area: { width: 33, height: 44, x: 132, y: 384 } });
});

test('embeddedFramesToContract: ratio-1 passes through; non-numeric frames skip; hashes strip', () => {
  const frames = {
    'm.cave.11112222': { x: 10, y: 20, w: 40, h: 40, ratio: 1 },
    'm.broken.33334444': { x: 'NaN' },
    'm.sky.55556666': { x: 5.5, y: 6.5, w: 31, h: 41, ratio: 2 },
  };
  const out = embeddedFramesToContract(frames);
  assert.deepEqual(out.cave, { width: 40, height: 40, x: 10, y: 20 });
  assert.deepEqual(out.sky, { width: 16, height: 21, x: 3, y: 3 });
  assert.equal(Object.keys(out).length, 2);
});
