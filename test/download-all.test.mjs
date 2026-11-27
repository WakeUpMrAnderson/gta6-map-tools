// The pure planning core of src/pipeline/download-all.mjs — the VPS archive
// filler. Target selection, child-step plans and the circuit breaker must be
// right BEFORE a multi-day run starts, so they are pure functions pinned here;
// the interactive shell (network, children, state) is exercised by --dry-run
// and a single --only smoke, never by a full run on this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { childPlan, lockVerdict, nextBackoff, planTargets } from '../src/pipeline/download-all.mjs';

const maps = [
  { key: 'big/one', status: 'not-added', sizeBytes: 500e6 },
  { key: 'small/two', status: 'not-added', sizeBytes: 4e6 },
  { key: 'ready/three', status: 'ready', sizeBytes: 10e6 },
  { key: 'unknown/four', status: 'not-added', sizeBytes: null },
];

test('planTargets: small first, unknown sizes last, ready skipped by default', () => {
  const { targets, skipped } = planTargets(maps);
  assert.deepEqual(targets.map((t) => t.key), ['small/two', 'big/one', 'unknown/four']);
  assert.ok(skipped.some((s) => s.key === 'ready/three'));
});

test('planTargets: ready maps are skipped unless forced; done-state skips per mode', () => {
  const state = { done: { 'small/two': { mode: 'lean' } } };
  const lean = planTargets(maps, { state, mode: 'lean' });
  assert.deepEqual(lean.targets.map((t) => t.key), ['big/one', 'unknown/four']);
  assert.ok(lean.skipped.some((s) => s.key === 'ready/three' && /ready/.test(s.reason)));
  assert.ok(lean.skipped.some((s) => s.key === 'small/two' && /lean run/.test(s.reason)));

  // The lean->media upgrade: the same done key must NOT block a media run.
  const media = planTargets(maps, { state, mode: 'media' });
  assert.ok(media.targets.some((t) => t.key === 'small/two'));

  const forced = planTargets(maps, { state, mode: 'lean', force: true });
  assert.equal(forced.targets.length, 4);
});

test('planTargets: previously refused maps stay skipped (needs a human), --only filters, --limit defers', () => {
  const state = { skipped: { 'big/one': { reason: 'world edge' } } };
  const a = planTargets(maps, { state });
  assert.ok(a.skipped.some((s) => s.key === 'big/one' && /human/.test(s.reason)));
  assert.ok(!a.targets.some((t) => t.key === 'big/one'));

  const b = planTargets(maps, { only: 'small' });
  assert.deepEqual(b.targets.map((t) => t.key), ['small/two']);

  const c = planTargets(maps, { limit: 2 });
  assert.deepEqual(c.targets.map((t) => t.key), ['small/two', 'big/one']);
  assert.deepEqual(c.deferred, ['unknown/four']);
});

test('childPlan: measure only when unregistered, media steps only in media mode', () => {
  const leanUnregistered = childPlan('g/s', { media: false, registered: false });
  assert.deepEqual(leanUnregistered.map((s) => s.label), ['measure', 'mirror', 'fetch-data', 'build-viewer-data']);

  const leanRegistered = childPlan('g/s', { media: false, registered: true });
  assert.deepEqual(leanRegistered.map((s) => s.label), ['mirror', 'fetch-data', 'build-viewer-data']);

  const mediaRegistered = childPlan('g/s', { media: true, registered: true });
  assert.deepEqual(mediaRegistered.map((s) => s.label),
    ['mirror', 'fetch-data', 'fetch-pin-images', 'optimize-images', 'build-viewer-data']);
});

test('nextBackoff: cooldown until 5 consecutive fails, pause at 5, abort at 12', () => {
  assert.equal(nextBackoff({ consecutiveFails: 0 }).action, 'continue');
  assert.equal(nextBackoff({ consecutiveFails: 4 }).action, 'continue');
  const pause = nextBackoff({ consecutiveFails: 5 });
  assert.equal(pause.action, 'pause');
  assert.equal(pause.ms, 15 * 60_000);
  const abort = nextBackoff({ consecutiveFails: 12 });
  assert.equal(abort.action, 'abort');
});

test('nextBackoff: one 701 pauses 30 min, three abort — before the fail counter matters', () => {
  const one = nextBackoff({ consecutiveFails: 1, seventies: 1 });
  assert.equal(one.action, 'pause');
  assert.equal(one.ms, 30 * 60_000);
  const three = nextBackoff({ consecutiveFails: 0, seventies: 3 });
  assert.equal(three.action, 'abort');
  assert.match(three.reason, /IP is being profiled/);
});

test('lockVerdict: a live node pid refuses the second run (the double-run guard)', () => {
  const v = lockVerdict('4242\n', { alive: true, isNodeImage: true });
  assert.deepEqual(v, { ok: false, holder: 4242 });
});

test('lockVerdict: dead pid, recycled non-node pid and garbage all stale-break', () => {
  // dead: the run crashed or rebooted -- a re-run continues.
  assert.deepEqual(lockVerdict('4242\n', { alive: false, isNodeImage: true }), { ok: true, stale: true, holder: 4242 });
  // recycled: the pid now belongs to something that is not node (Linux /proc
  // check); the original downloader is gone, so breaking the lock is safe.
  assert.deepEqual(lockVerdict('4242', { alive: true, isNodeImage: false }), { ok: true, stale: true, holder: 4242 });
  // garbage content: no usable pid, break and take over.
  assert.deepEqual(lockVerdict('not a pid', {}), { ok: true, stale: true, holder: null });
  assert.deepEqual(lockVerdict(null, {}), { ok: true, stale: true, holder: null });
});
