// Tests for lib/bundle.mjs: the single-game bundle assembly rules.
//
//   Run:  node --test test/bundle.test.mjs
//
// Deps: none. The bundle contract is "viewer runtime files only, rewritten
// into the bundle's game, or refuse": these tests pin the index.html
// rewrites (a bundle that boots into Hallownest renders void), the maps-index
// filter, what ships per map, and the refusal when a rewrite literal is
// missing (a silently-wrong bundle is worse than a failed build).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assembleBundle, rewriteViewerIndex, VIEWER_REWRITES } from '../src/lib/bundle.mjs';

// The smallest viewer shell that carries all the literals the rewrites and
// injections target.
const FAKE_INDEX = `<html><head></head><div class="panel" id="hubPanel">
    <a href="hub.html" class="btn" title="Open Map Hub">← Hub</a>
  </div><script>
  const DEFAULT_MAP = 'hollow-knight/hallownest';
  select.innerHTML = \`<option value="\${DEFAULT_MAP}">Hallownest</option>\`;
</script></html>`;

function fixtureArchive() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-bundle-'));
  const game = 'fixture-game', slug = 'fixture-map';
  const put = (rel, content) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const payload = {
    key: `${game}/${slug}`, tileSets: ['day-v1'],
    points: [{ x: 1, y: 2 }, { x: 3, y: 4 }],
  };
  put(`viewer/maps/${game}/${slug}/overlay.json`, JSON.stringify(payload));
  put(`viewer/maps/${game}/${slug}/overlay.js`, `window.__OVERLAY__ = ${JSON.stringify(payload)};`);
  put(`data/${game}/${slug}/markers.json`, '{"bench":{"x":0,"y":0,"width":33,"height":44}}');
  put(`data/${game}/${slug}/markers.png`, 'png-bytes');
  put(`tiles/${game}/${slug}/day-v1/8/100/101.jpg`, 'tile-8-100-101');
  put(`tiles/${game}/${slug}/day-v1/8/100/102.jpg`, 'tile-8-100-102');
  put(`tiles/${game}/${slug}/day-v1/9/200/201.jpg`, 'tile-9-200-201');
  put(`media/${game}/${slug}/1089807.webp`, 'pin-image');
  put(`data/${game}/guides.json`, JSON.stringify({
    game, guides: [{ slug: 'banks', title: 'All Banks', intro: '', rows: [{ title: 'A Bank', locationId: 1089807 }] }],
  }));
  // Rebuild inputs must NOT ship: the rest of the data dir stays behind.
  put(`data/${game}/${slug}/map-data.json`, '{"map":{}}');
  put(`data/${game}/${slug}/pins.json`, '[]');
  // Another game must not leak into the bundle.
  put(`tiles/other-game/other-map/8/1/1.jpg`, 'other-game tile');
  return { root, game, slug };
}

test('rewriteViewerIndex: both literals rewrite; a missing literal is a hard error', () => {
  const out = rewriteViewerIndex(FAKE_INDEX, 'fixture-game/fixture-map', 'Fixture Map');
  assert.ok(out.includes(`const DEFAULT_MAP = 'fixture-game/fixture-map';`));
  assert.ok(!out.includes('hollow-knight/hallownest'));
  assert.ok(out.includes('>Fixture Map</option>'));
  assert.ok(!out.includes('hub.html')); // the bundle has no hub: the link is stripped
  // Stripping either literal must refuse -- the rewrite is verified, not best-effort.
  assert.throws(() => rewriteViewerIndex(FAKE_INDEX.replace('Hallownest', 'Other'), 'g/m', 'T'), /literal not found/);
  assert.throws(() => rewriteViewerIndex(FAKE_INDEX.replace('DEFAULT_MAP', 'OTHER'), 'g/m', 'T'), /literal not found/);
  assert.deepEqual(VIEWER_REWRITES('g/m', 'T')[0][1], `const DEFAULT_MAP = 'g/m';`);
});

test('assembleBundle: ships viewer runtime files only, nothing else', async () => {
  const { root, game, slug } = fixtureArchive();
  const dest = path.join(root, 'bundle');
  fs.writeFileSync(path.join(root, 'viewer-index.html'), FAKE_INDEX);
  const maps = [{ game, slug, title: 'Fixture Map', pageUrl: 'https://mapgenie.io/fixture-game/maps/fixture-map' }];
  const { perMap, files, bytes } = await assembleBundle({
    maps, viewerIndex: path.join(root, 'viewer-index.html'), archiveRoot: root, dest,
  });

  assert.equal(perMap.length, 1);
  assert.equal(perMap[0].pins, 2);
  assert.equal(perMap[0].tiles, 3);
  assert.equal(perMap[0].media, 1);
  assert.ok(files >= 9); // index, maps-index, overlay pair, markers pair, 3 tiles, 1 media, README, manifest
  assert.ok(bytes > 0);

  // The rewrites landed; the bundle boots into its own game.
  const index = fs.readFileSync(path.join(dest, 'viewer', 'index.html'), 'utf8');
  assert.ok(index.includes(`const DEFAULT_MAP = '${game}/${slug}';`));
  assert.ok(index.includes(`>${'Fixture Map'}</option>`));

  // The switcher feed is filtered and names the bundle's default.
  const idx = JSON.parse(fs.readFileSync(path.join(dest, 'viewer', 'maps-index.json'), 'utf8'));
  assert.deepEqual(idx, {
    maps: [{ key: `${game}/${slug}`, game, slug, title: 'Fixture Map' }],
    defaultMap: `${game}/${slug}`,
  });

  // Runtime files shipped...
  for (const rel of [
    'viewer/maps/fixture-game/fixture-map/overlay.js',
    'viewer/maps/fixture-game/fixture-map/overlay.json',
    'data/fixture-game/fixture-map/markers.json',
    'data/fixture-game/fixture-map/markers.png',
    // The script flavour: a file:// page cannot fetch() or sync-XHR the JSON,
    // so the frame map must ship as <script> payload too.
    'data/fixture-game/fixture-map/markers.js',
    'tiles/fixture-game/fixture-map/day-v1/8/100/101.jpg',
    'media/fixture-game/fixture-map/1089807.webp',
  ]) assert.ok(fs.existsSync(path.join(dest, rel)), rel);
  // ...and rebuild inputs + other games did not.
  assert.ok(!fs.existsSync(path.join(dest, 'data/fixture-game/fixture-map/map-data.json')));
  assert.ok(!fs.existsSync(path.join(dest, 'data/fixture-game/fixture-map/pins.json')));
  assert.ok(!fs.existsSync(path.join(dest, 'tiles/other-game')));

  // The marker script flavour carries the frames as window.__MARKERS__.
  const markerJs = fs.readFileSync(path.join(dest, 'data/fixture-game/fixture-map/markers.js'), 'utf8');
  assert.ok(markerJs.startsWith('window.__MARKERS__ = '));
  assert.ok(markerJs.includes('"bench"'));

  // The written guides ship as the viewer's script payload.
  const guidesJs = fs.readFileSync(path.join(dest, 'viewer/guides/fixture-game.js'), 'utf8');
  assert.ok(guidesJs.startsWith('window.__GUIDES__ = '));
  assert.ok(guidesJs.includes('"banks"'));

  // PWA wrapper: manifest + cache-first service worker, wired into the shell.
  const pwaDest = path.join(root, 'bundle-pwa');
  await assembleBundle({
    maps, viewerIndex: path.join(root, 'viewer-index.html'), archiveRoot: root, dest: pwaDest, pwa: true,
  });
  const pwaManifest = JSON.parse(fs.readFileSync(path.join(pwaDest, 'manifest.webmanifest'), 'utf8'));
  assert.equal(pwaManifest.start_url, './viewer/index.html');
  const sw = fs.readFileSync(path.join(pwaDest, 'sw.js'), 'utf8');
  assert.ok(sw.includes('cache.put'));
  assert.ok(fs.readFileSync(path.join(pwaDest, 'viewer/index.html'), 'utf8').includes('manifest.webmanifest'));

  // Provenance: the manifest names the game, counts and sizes.
  const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'bundle-manifest.json'), 'utf8'));
  assert.equal(manifest.game, game);
  assert.equal(manifest.defaultMap, `${game}/${slug}`);
  assert.equal(manifest.maps[0].pins, 2);
  assert.equal(manifest.files, files);
  assert.equal(manifest.bytes, bytes);

  // The README carries the attribution block (the DMCA hygiene doc).
  const readme = fs.readFileSync(path.join(dest, 'README.md'), 'utf8');
  assert.ok(readme.includes('redistribution'));
  assert.ok(readme.includes('MapGenie.io'));

  fs.rmSync(root, { recursive: true, force: true });
});
