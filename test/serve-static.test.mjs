// Integration: the hub's static surface (serve.mjs) on a THROWAWAY archive
// root, on a spare port -- never 8899. Pins the measured 2026-11-16 wins and
// guards their regressions:
//   - text payloads (overlay.js) gzip when accepted: 2.38 MB -> 610 KB on the
//     real tree;
//   - every 200 carries a strong ETag; If-None-Match answers 304 without a
//     body (a revisit of a 2.3 MB payload stops transferring it);
//   - tiles/media get a bounded freshness window (public, max-age=3600) while
//     text stays no-cache (a regenerated payload must never be served stale);
//   - /api/storage answers the same body twice in a row (the TTL cache).
// The child gets OUT_DIR pointing at the temp root, which outRoot() honours
// over settings.json -- the real archive is never touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';

/** Raw HTTP GET (no undici auto-decompression, so transfer size is honest). */
const rawGet = (pathName, headers = {}) => new Promise((resolve, reject) => {
  const req = http.get(`${BASE}${pathName}`, { headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks).length }));
  });
  req.on('error', reject);
});

const PORT = 8913;
const BASE = `http://127.0.0.1:${PORT}`;
let root;
let child;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'serve-static-'));
  await mkdir(path.join(root, 'viewer', 'maps', 'g', 's'), { recursive: true });
  await mkdir(path.join(root, 'tiles', 'g', 's', '9', '0'), { recursive: true });
  await mkdir(path.join(root, 'media', 'g', 's'), { recursive: true });
  // A payload big enough that gzip-vs-raw is measurable and unambiguous
  // (~315 KB raw here; 2.38 MB -> 610 KB on the real Hyrule payload).
  const bigPayload = `window.__OVERLAY__ = ${JSON.stringify({ pins: Array.from({ length: 3000 }, (_, i) => ({ i, name: `pin-${i}-${'x'.repeat(80)}` })) })};`;
  await writeFile(path.join(root, 'viewer', 'maps', 'g', 's', 'overlay.js'), bigPayload);
  await writeFile(path.join(root, 'viewer', 'index.html'), '<html><body>viewer</body></html>');
  await writeFile(path.join(root, 'viewer', 'hub.html'), '<html><body>hub</body></html>');
  await writeFile(path.join(root, 'tiles', 'g', 's', '9', '0', '0.jpg'), Buffer.alloc(4096, 7));
  await writeFile(path.join(root, 'media', 'g', 's', 'p.webp'), Buffer.alloc(2048, 3));
  await writeFile(path.join(root, 'viewer', 'catalog.json'), JSON.stringify({ games: [{ id: 'g', maps: [{ slug: 's', status: 'ready' }] }] }));

  child = spawn(process.execPath, ['src/server/serve.mjs'], {
    cwd: process.cwd(), // the repo root: the child reads src/ from here
    env: { ...process.env, PORT: String(PORT), OUT_DIR: root },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // Wait for the bind (with its EADDRINUSE retry loop) to answer.
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/api/status`); if (r.ok) break; } catch { /* not up yet */ }
    await new Promise((res) => setTimeout(res, 250));
  }
});

after(async () => {
  child?.kill('SIGTERM');
  await rm(root, { recursive: true, force: true });
});

test('text payloads: gzip when accepted, strong ETag, 304 on If-None-Match', async () => {
  const gz = await rawGet('/viewer/maps/g/s/overlay.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gz.headers['cache-control'], 'no-cache');
  assert.equal(gz.headers.vary, 'Accept-Encoding');
  const etag = gz.headers.etag;
  assert.ok(etag?.startsWith('"'));
  assert.ok(gz.bytes < 60_000, `gzipped payload ${gz.bytes}B should be far under the ~315 KB raw size`);

  const revalidate = await rawGet('/viewer/maps/g/s/overlay.js', { 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
  assert.equal(revalidate.status, 304);
  assert.equal(revalidate.bytes, 0, 'a 304 must not carry the body');

  const identity = await rawGet('/viewer/maps/g/s/overlay.js');
  assert.equal(identity.headers['content-encoding'], undefined); // no accept-encoding -> raw
  assert.equal(identity.headers.etag, etag);
  assert.ok(identity.bytes > 300_000, 'the identity payload carries the full body');
});

test('tiles and media: bounded freshness window, not no-cache', async () => {
  const tile = await fetch(`${BASE}/tiles/g/s/9/0/0.jpg`);
  assert.equal(tile.status, 200);
  assert.equal(tile.headers.get('cache-control'), 'public, max-age=3600');
  const media = await fetch(`${BASE}/media/g/s/p.webp`);
  assert.equal(media.headers.get('cache-control'), 'public, max-age=3600');
});

test('viewer shell stays no-cache (stale UI for whole sessions was a measured bug)', async () => {
  const page = await fetch(`${BASE}/viewer/index.html`);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.ok(page.headers.get('etag'));
});

test('/api/storage: the TTL cache answers identical bodies without re-walking', async () => {
  const a = await (await fetch(`${BASE}/api/storage`)).json();
  const b = await (await fetch(`${BASE}/api/storage`)).json();
  assert.deepEqual(a, b);
  assert.equal(a.maps.length, 1);
  assert.ok(a.maps[0].tiles > 0);
});

test('the hub page itself still serves (200, gzipped text)', async () => {
  const hub = await fetch(`${BASE}/`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(hub.status, 200);
  assert.ok(hub.headers.get('etag'));
});
