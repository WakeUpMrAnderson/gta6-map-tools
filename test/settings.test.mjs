// The downloader proxy setting (BACKLOG 2d): settings.json parsing and the
// spawn-env merge. These pin the single-source-of-truth contract the server
// relies on: settings wins over the shell -- a set proxy overrides shell
// values, an unset one strips them so the child really goes direct, NO_PROXY
// always pins localhost, and a malformed settings file degrades to "no proxy"
// instead of crashing a download.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readSettings, spawnEnv } from '../src/lib/settings.mjs';

const defaults = (proxy) => ({ proxy, downloadConcurrency: 1, errorLog: true, dataDir: null });

function withSettingsFile(body, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mg-settings-'));
  try {
    if (body !== null) writeFileSync(path.join(dir, 'settings.json'), body);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('readSettings: a stored proxy comes back as { proxy: url }', () => {
  withSettingsFile('{"proxy":"http://10.0.0.1:8080"}', (dir) => {
    assert.deepEqual(readSettings(dir), defaults('http://10.0.0.1:8080'));
  });
});

test('readSettings: missing file and {} both mean no proxy', () => {
  withSettingsFile(null, (dir) => {
    assert.deepEqual(readSettings(dir), defaults(null));
  });
  withSettingsFile('{}', (dir) => {
    assert.deepEqual(readSettings(dir), defaults(null));
  });
});

test('readSettings: a malformed JSON file is treated as empty, never thrown', () => {
  withSettingsFile('{"proxy": "http://10.0.0.1:8080"', (dir) => {
    assert.deepEqual(readSettings(dir), defaults(null));
  });
  withSettingsFile('not json at all', (dir) => {
    assert.deepEqual(readSettings(dir), defaults(null));
  });
});

test('readSettings: a non-string or blank proxy is no proxy', () => {
  withSettingsFile('{"proxy": 42}', (dir) => {
    assert.deepEqual(readSettings(dir), defaults(null));
  });
  withSettingsFile('{"proxy": "   "}', (dir) => {
    assert.deepEqual(readSettings(dir), defaults(null));
  });
});

test('spawnEnv: a set proxy overrides the shell values', () => {
  const base = {
    HTTP_PROXY: 'http://shell:1',
    HTTPS_PROXY: 'http://shell:1',
    http_proxy: 'http://shell:1',
    NO_PROXY: 'internal.corp',
    PATH: '/bin',
  };
  const env = spawnEnv(base, { proxy: 'http://p:2' });
  assert.equal(env.HTTP_PROXY, 'http://p:2');
  assert.equal(env.HTTPS_PROXY, 'http://p:2');
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1');
  // the lowercase twin would win Node's lookup and silently defeat the override
  assert.equal(env.http_proxy, undefined);
  // everything else is carried through untouched
  assert.equal(env.PATH, '/bin');
  // baseEnv itself must not be mutated
  assert.equal(base.HTTP_PROXY, 'http://shell:1');
  assert.equal(base.NO_PROXY, 'internal.corp');
});

test('spawnEnv: an unset proxy strips the shell values (settings wins = direct)', () => {
  const env = spawnEnv({
    HTTP_PROXY: 'http://shell:1',
    HTTPS_PROXY: 'http://shell:1',
    http_proxy: 'http://shell:1',
    NODE_USE_ENV_PROXY: '1',
    NO_PROXY: 'internal.corp',
  }, defaults(null));
  assert.equal('HTTP_PROXY' in env, false);
  assert.equal('HTTPS_PROXY' in env, false);
  assert.equal('http_proxy' in env, false);
  assert.equal('NODE_USE_ENV_PROXY' in env, false);
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1');
});

test('spawnEnv: NO_PROXY is always present, in both branches', () => {
  assert.equal(spawnEnv({}, { proxy: 'http://p:2' }).NO_PROXY, 'localhost,127.0.0.1');
  assert.equal(spawnEnv({}, defaults(null)).NO_PROXY, 'localhost,127.0.0.1');
  // and it overwrites whatever the shell carried in
  assert.equal(spawnEnv({ NO_PROXY: 'other', no_proxy: 'other' }, { proxy: 'http://p:2' }).NO_PROXY, 'localhost,127.0.0.1');
  assert.equal(spawnEnv({ NO_PROXY: 'other', no_proxy: 'other' }, defaults(null)).NO_PROXY, 'localhost,127.0.0.1');
});

// --- BACKLOG 11 fields ---

test('readSettings: downloadConcurrency clamps to 1..2, default 1', () => {
  withSettingsFile('{}', (dir) => {
    assert.equal(readSettings(dir).downloadConcurrency, 1);
  });
  withSettingsFile('{"downloadConcurrency": 2}', (dir) => {
    assert.equal(readSettings(dir).downloadConcurrency, 2);
  });
  withSettingsFile('{"downloadConcurrency": 9}', (dir) => {
    assert.equal(readSettings(dir).downloadConcurrency, 2);
  });
  withSettingsFile('{"downloadConcurrency": 0}', (dir) => {
    assert.equal(readSettings(dir).downloadConcurrency, 1);
  });
  withSettingsFile('{"downloadConcurrency": 1.7}', (dir) => {
    assert.equal(readSettings(dir).downloadConcurrency, 1);
  });
});

test('readSettings: errorLog defaults ON and honours an explicit false', () => {
  withSettingsFile('{}', (dir) => {
    assert.equal(readSettings(dir).errorLog, true);
  });
  withSettingsFile('{"errorLog": false}', (dir) => {
    assert.equal(readSettings(dir).errorLog, false);
  });
});

test('readSettings: dataDir resolves to an absolute path, absent stays null', () => {
  withSettingsFile('{"dataDir": "D:/archive"}', (dir) => {
    const got = readSettings(dir).dataDir;
    assert.equal(got, path.resolve('D:/archive'));
  });
  withSettingsFile('{}', (dir) => {
    assert.equal(readSettings(dir).dataDir, null);
  });
});

test('spawnEnv: dataDir reaches children as OUT_DIR; absent stays unset', () => {
  const withDir = spawnEnv({}, { proxy: null, dataDir: 'D:/archive' });
  assert.equal(withDir.OUT_DIR, 'D:/archive');
  const without = spawnEnv({ OUT_DIR: 'D:/stale' }, { proxy: null, dataDir: null });
  assert.equal('OUT_DIR' in without, false);
});
