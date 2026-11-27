// FEATURE TESTS (P0, read-only) — the user-facing hub behaviors from
// knowledge/feature-map.md, verified against the REAL archive on a throwaway
// server (:8915 — never 8899). One user flow per test; every assertion is an
// observable a human could check (status lines, file presence, JSON shapes).
//
// This reads the machine's real archive (via settings.json dataDir — the
// outRoot fallback under test since bb7d2c0). Like the coord-conversions
// artifact reads, it fails loudly when the archive is missing: a drift guard
// that skips is a drift guard that lies.
//
// Deeper mutating passes (verify jobs, re-add, browser flows) are procedures
// in .zcode/skills/verify/SKILL.md, not automated here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { countPointsOutside } from '../src/lib/extent.mjs';

const PORT = 8915;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
let ROOT;

const get = (p, headers = {}) => new Promise((resolve, reject) => {
  const req = http.get(`${BASE}${p}`, { headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
});

const json = async (p, headers) => JSON.parse((await get(p, headers)).body.toString('utf8'));

before(async () => {
  // The archive root comes from settings.json dataDir via the outRoot()
  // fallback (bb7d2c0) — no OUT_DIR here on purpose: this exercises the
  // resolver exactly the way a bare `node src/server/serve.mjs` runs.
  ROOT = path.resolve('D:/Games/_maps');
  await access(path.join(ROOT, 'viewer', 'catalog.json'), constants.F_OK); // fail fast, clearly
  child = spawn(process.execPath, ['src/server/serve.mjs'], {
    cwd: process.cwd(), env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  for (let i = 0; i < 60; i++) {
    try { const r = await get('/api/status'); if (r.status === 200) return; } catch { /* booting */ }
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error('server did not answer on ' + PORT);
});

after(async () => { child?.kill('SIGTERM'); });

test('feature: the hub page loads and revalidates (ETag/304)', async () => {
  // '/' redirects to /viewer/hub.html so the browser URL carries /viewer/
  // and the pages' relative links (settings.html, hub.html) resolve.
  const root = await get('/');
  assert.equal(root.status, 302);
  assert.equal(root.headers.location, '/viewer/hub.html');
  const first = await get('/viewer/hub.html');
  assert.equal(first.status, 200);
  assert.match(first.headers['content-type'] ?? '', /text\/html/);
  const etag = first.headers.etag;
  assert.ok(etag, 'hub page carries a strong ETag');
  const revalidate = await get('/viewer/hub.html', { 'If-None-Match': etag });
  assert.equal(revalidate.status, 304);
});

test('feature: the served hand-written pages ARE the tracked source (no drift)', async () => {
  // out/viewer/*.html are tracked source (the .gitignore exception); serve.mjs
  // prefers them over HTTP and ctl start deploys them into the archive for
  // file:// opens. If the archive's copies diverge, someone edited the
  // archive page directly or skipped the deploy -- fail loudly, never serve
  // two different hubs.
  for (const name of ['hub.html', 'index.html', 'settings.html']) {
    const tracked = await readFile(path.join('out', 'viewer', name));
    const served = await get(`/viewer/${name}`);
    assert.equal(served.status, 200);
    assert.match(served.headers['content-type'] ?? '', /text\/html/);
    assert.ok(served.body.equals(tracked),
      `${name}: the archive page drifted from the tracked source — deploy (ctl restart) or edit out/viewer/${name} instead`);
  }
});

test('feature: the settings page carries the moved sections (quick drawer split)', async () => {
  // The 2026-11-22 split: the hub drawer keeps only quick settings (proxy
  // status, parallel maps, the log toggle, storage); everything else lives
  // here. The page must reference each section's own controls -- a section
  // whose markup vanished in a refactor fails loudly here.
  const page = (await get('/viewer/settings.html')).body.toString('utf8');
  for (const marker of ['id="proxyInput"', 'id="proxySave"', 'id="proxyClear"',
    'id="archiveRoot"', 'id="dirBrowse"', 'id="dirMove"',
    'id="catalogRebuild"', 'id="catalogUpdate"', 'id="coversRefresh"', 'id="coversCancel"',
    'id="verifyActions"', 'id="errorsList"', 'id="storageBody"']) {
    assert.ok(page.includes(marker), `settings.html is missing ${marker}`);
  }
  // And the hub drawer must NOT carry the moved controls anymore.
  const hub = (await get('/viewer/hub.html')).body.toString('utf8');
  for (const gone of ['id="proxyInput"', 'id="catalogRebuild"', 'id="dirBrowse"', 'id="verifyActions"', 'id="errorsList"', 'id="storageBody"']) {
    assert.ok(!hub.includes(gone), `the hub drawer still carries ${gone} — it moved to settings.html`);
  }
  assert.ok(hub.includes('id="storageSummary"'), 'the drawer keeps the one-line storage summary');
  assert.ok(hub.includes('settings.html'), 'the hub drawer must link to the settings page');
});

test('feature: the catalog is coherent — every ready map has manifest + payload', async () => {
  const catalog = await json('/api/catalog');
  assert.ok(catalog.games.length > 200, `catalog has ${catalog.games.length} games`);
  let ready = 0;
  for (const g of catalog.games) {
    for (const m of g.maps) {
      if (m.status !== 'ready') continue;
      ready++;
      const key = `${g.id}/${m.slug}`;
      const manifest = JSON.parse(await readFile(path.join(ROOT, 'manifests', g.id, `${m.slug}.json`), 'utf8'));
      assert.equal(manifest.missing?.length ?? 0, 0, `${key}: manifest has missing tiles`);
      assert.equal(manifest.present, manifest.expected, `${key}: manifest present==expected`);
      const payload = JSON.parse(await readFile(path.join(ROOT, 'viewer', 'maps', g.id, m.slug, 'overlay.json'), 'utf8'));
      assert.equal(payload.key, key, `${key}: payload is for this map`);
      assert.ok(Array.isArray(payload.points), `${key}: payload carries points`);
    }
  }
  assert.ok(ready > 15, `ready maps in the archive: ${ready}`);
});

test('feature: the catalog carries the site sort data — featured rank, discovery stamp, series', async () => {
  // The hub's default sort renders the STORED order as-is, so the order
  // itself is asserted here: featured-order ascending (the mapgenie site's
  // own Featured sort, lib/catalog.mjs), unranked games last, and every game
  // carrying the discovery stamp the Latest sort needs (a rebuild must
  // never re-stamp an old game).
  const catalog = await json('/api/catalog');
  const games = catalog.games;
  for (const g of games) {
    assert.equal(typeof g.discoveredAt, 'string', `${g.id}: discoveredAt is an ISO stamp`);
    assert.ok(!Number.isNaN(new Date(g.discoveredAt).getTime()), `${g.id}: discoveredAt parses`);
    if (g.featuredOrder != null) assert.equal(typeof g.featuredOrder, 'number', `${g.id}: featuredOrder is a number`);
    if (g.series) {
      assert.equal(typeof g.series.title, 'string', `${g.id}: series has a title`);
      assert.equal(typeof g.series.rank, 'number', `${g.id}: series has a group rank`);
      assert.equal(typeof g.series.pos, 'number', `${g.id}: series has a within-group position`);
    }
  }
  const fos = games.filter((g) => g.featuredOrder != null).map((g) => g.featuredOrder);
  assert.equal(new Set(fos).size, fos.length, 'featuredOrder is unique where present');
  let seenUnranked = false;
  let prev = -1;
  for (const g of games) {
    if (g.featuredOrder == null) { seenUnranked = true; continue; }
    assert.ok(!seenUnranked, `${g.id}: unranked games sort after ranked ones`);
    assert.ok(g.featuredOrder > prev, `${g.id}: featuredOrder ascends through the stored order`);
    prev = g.featuredOrder;
  }
  assert.ok(fos.length > 200, `${fos.length} games carry the site's featured rank`);
});

test('feature: pin-driven extent holds across the WHOLE archive — zero pins outside any rect', async () => {
  // The invariant the Hyrule void-band miss (2026-11-17) broke and the
  // pin-driven expansion + auto-extension restored: every payload's points
  // sit inside its payload rect. countPointsOutside is the same function the
  // hub's add-time auto-extension triggers on.
  const catalog = await json('/api/catalog');
  const offenders = [];
  for (const g of catalog.games) {
    for (const m of g.maps) {
      if (m.status !== 'ready') continue;
      const payload = JSON.parse(await readFile(path.join(ROOT, 'viewer', 'maps', g.id, m.slug, 'overlay.json'), 'utf8'));
      const outside = countPointsOutside(payload.points ?? [], payload.rect);
      if (outside > 0) offenders.push(`${g.id}/${m.slug}: ${outside}/${payload.points.length} pins outside`);
    }
  }
  assert.deepEqual(offenders, [], 'maps with pins outside their mirrored rect (run extend-rect + mirror delta on them)');
});

test('feature: pin sprites exist for every ready map (no dot fallback)', async () => {
  // The marker-contract fix (2026-11-17): fetch-data saves markers.json/png
  // from the legacy URL or the marker_sprite_url field. A missing pair means
  // the map's pins render as dots.
  const catalog = await json('/api/catalog');
  const missing = [];
  for (const g of catalog.games) {
    for (const m of g.maps) {
      if (m.status !== 'ready') continue;
      const dir = path.join(ROOT, 'data', g.id, m.slug);
      for (const f of ['markers.json', 'markers.png']) {
        try { await access(path.join(dir, f), constants.F_OK); }
        catch { missing.push(`${g.id}/${m.slug}/${f}`); }
      }
    }
  }
  assert.deepEqual(missing, [], 'ready maps missing their marker sprite pair');
});

test('feature: the viewer shell + index + catalog serve, and payloads gzip', async () => {
  const shell = await get('/viewer/index.html', { 'Accept-Encoding': 'gzip' });
  assert.equal(shell.status, 200);
  const index = await get('/viewer/maps-index.json', { 'Accept-Encoding': 'gzip' });
  assert.equal(index.status, 200);
  const catalog = await get('/viewer/catalog.json', { 'Accept-Encoding': 'gzip' });
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers['content-encoding'], 'gzip', 'catalog.json gzips when accepted');
  const hyrule = await get('/viewer/maps/zelda-tears-of-the-kingdom/hyrule/overlay.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(hyrule.status, 200);
  assert.equal(hyrule.headers['content-encoding'], 'gzip');
  assert.ok(hyrule.body.length < 1_000_000, `the 2.38 MB Hyrule payload gzips under 1 MB (got ${hyrule.body.length})`);
});

test('feature: tiered caching — tiles bounded, text revalidating, traversal blocked', async () => {
  const catalog = JSON.parse((await get('/viewer/catalog.json')).body.toString('utf8'));
  const g = catalog.games.find((x) => x.id === 'zelda-tears-of-the-kingdom');
  const manifest = JSON.parse(await readFile(path.join(ROOT, 'manifests', 'zelda-tears-of-the-kingdom', 'hyrule.json'), 'utf8'));
  const tileRel = Object.keys(manifest.sizes)[0];
  const tile = await get(`/tiles/${tileRel}`);
  assert.equal(tile.status, 200);
  assert.equal(tile.headers['cache-control'], 'public, max-age=3600');
  const page = await get('/viewer/index.html');
  assert.equal(page.headers['cache-control'], 'no-cache');
  const traversal = await get('/..%2fsettings.json');
  assert.ok(traversal.status === 403 || traversal.status === 404, 'traversal never serves the file');
});

test('feature: verify records, storage cache, and errors read back', async () => {
  const verify = await json('/api/verify');
  assert.equal(typeof verify.records, 'object');
  for (const [key, rec] of Object.entries(verify.records)) {
    assert.equal(typeof rec.expected, 'number', `${key}: expected is a number`);
    assert.equal(rec.present, rec.expected, `${key}: a record on a ready map must be complete`);
  }
  const storage1 = await json('/api/storage');
  const storage2 = await json('/api/storage');
  assert.deepEqual(storage1, storage2, 'the storage TTL cache answers identical bodies');
  const errors = await json('/api/errors');
  assert.ok(Array.isArray(errors.errors));
});

test('feature: the SSE log stream connects', async () => {
  await new Promise((resolve, reject) => {
    const req = http.get(`${BASE}/api/logs/zelda-tears-of-the-kingdom/hyrule`, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'] ?? '', /text\/event-stream/);
      res.once('data', (c) => {
        assert.match(c.toString(), /: connected/);
        req.destroy();
        resolve();
      });
    });
    req.on('error', reject);
    setTimeout(() => reject(new Error('SSE never connected')), 3000);
  });
});
