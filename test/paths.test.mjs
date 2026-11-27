// The archive-root resolver (lib/paths.mjs resolveOutRoot): OUT_DIR env wins
// over everything, then settings.json's dataDir (the bb7d2c0 fallback that
// keeps bare CLI runs and the test suite on the relocated tree), then the
// repo's out/ anchored to cwd. Pinned here purely -- injected env, settings
// and cwd -- because the only test that used to protect the fallback was
// coord-conversions' archive-artifact reads, which are machine-state by
// design (they need a built archive to exist at all).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveOutRoot } from '../src/lib/paths.mjs';

test('resolveOutRoot: OUT_DIR wins over a configured dataDir (the hub hands it per spawn)', () => {
  const got = resolveOutRoot({
    env: { OUT_DIR: 'D:/Games/_maps' },
    settings: { dataDir: 'D:/other' },
    cwd: '/repo',
  });
  assert.equal(got, path.resolve('D:/Games/_maps'));
});

test('resolveOutRoot: without OUT_DIR, settings.json dataDir is the archive root', () => {
  const got = resolveOutRoot({ env: {}, settings: { dataDir: 'D:/Games/_maps' }, cwd: '/repo' });
  assert.equal(got, path.resolve('D:/Games/_maps'));
});

test('resolveOutRoot: an empty-string OUT_DIR counts as unset', () => {
  const got = resolveOutRoot({ env: { OUT_DIR: '' }, settings: { dataDir: 'D:/archive' }, cwd: '/repo' });
  assert.equal(got, path.resolve('D:/archive'));
});

test('resolveOutRoot: no env, no dataDir -> the repo default anchored to cwd', () => {
  const got = resolveOutRoot({ env: {}, settings: null, cwd: '/repo' });
  assert.equal(got, path.resolve('/repo', 'out'));
});

test('resolveOutRoot: a relative OUT_DIR resolves against cwd, like the literals it replaced', () => {
  const got = resolveOutRoot({ env: { OUT_DIR: 'out' }, settings: null, cwd: '/repo' });
  assert.equal(got, path.resolve('/repo', 'out'));
});
