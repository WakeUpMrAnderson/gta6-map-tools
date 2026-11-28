#!/usr/bin/env node
// Single-game bundle builder: assembles a standalone, viewer-only distribution
// for one game out of the local archive -- no hub, no server, no pipeline code.
// The bundle boots straight into its game (viewer/index.html opens from disk,
// file:// payloads via overlay.js) and carries nothing but what the viewer
// loads: the overlay pair, the tile pyramid, the marker sprite pair and any
// mirrored pin media. The rules for WHAT ships live in lib/bundle.mjs
// (test/bundle.test.mjs pins them); this shell decides WHICH maps.
//
// Usage:
//   node src/pipeline/build-bundle.mjs <game> [--map <slug>] [--dest <dir>]
//                                           [--webp-tiles] [--pwa]
//
// <game> maps must be ready (overlay payload + tile manifest on disk).
// Default dest: <repo>/out/bundle-<game> (gitignored like the rest of out/).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allMaps, overlayDir, manifestPath } from '../lib/maps.mjs';
import { outPath } from '../lib/paths.mjs';
import { assembleBundle } from '../lib/bundle.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// The tracked viewer shell is the source of truth for code; the archive's
// copy only matches when the two are in sync (cmp-verified 2026-11-28, they
// are identical) -- reading the repo file sidesteps the question entirely.
const VIEWER_INDEX = path.join(REPO, 'out', 'viewer', 'index.html');

const args = process.argv.slice(2);
const game = args.find((a) => !a.startsWith('--'));
if (!game || game.includes('/')) {
  console.error('usage: node src/pipeline/build-bundle.mjs <game> [--map <slug>] [--dest <dir>]');
  process.exit(1);
}
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};
const onlySlug = flag('map');
const dest = path.resolve(flag('dest') ?? path.join(REPO, 'out', `bundle-${game}`));

// allMaps() covers both the hand registry and the generated one; ready means
// the on-disk artifacts exist, not a catalog status field (the catalog is a
// hub-only convenience the bundle does not carry).
const gameMaps = allMaps().filter((m) => m.game === game && (!onlySlug || m.slug === onlySlug));
if (gameMaps.length === 0) {
  console.error(`no registry entries for ${game}${onlySlug ? `/${onlySlug}` : ''} -- add the map first (measure.mjs + mirror.mjs)`);
  process.exit(1);
}

const ready = [];
for (const m of gameMaps) {
  const missing = [
    [path.join(overlayDir(m), 'overlay.js'), 'overlay payload (build-viewer-data.mjs)'],
    [manifestPath(m), 'tile manifest (mirror.mjs)'],
  ].filter(([p]) => !fs.existsSync(p));
  if (missing.length) {
    console.log(`skip ${m.game}/${m.slug}: missing ${missing.map(([, what]) => what).join(', ')}`);
    continue;
  }
  ready.push(m);
}
if (ready.length === 0) {
  console.error(`no ready maps for ${game} -- nothing to bundle`);
  process.exit(1);
}

const { perMap, files, bytes } = await assembleBundle({
  maps: ready,
  viewerIndex: VIEWER_INDEX,
  archiveRoot: outPath(),
  dest,
  webpTiles: args.includes('--webp-tiles'),
  pwa: args.includes('--pwa'),
});

const gb = (n) => `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
console.log(`bundle: ${dest}`);
for (const m of perMap) {
  console.log(`  ${m.key}: ${m.pins} pins, ${m.tiles.toLocaleString()} tiles, ${m.media} media files, sets [${m.tileSets.join(', ')}]`);
}
console.log(`total: ${files.toLocaleString()} files, ${(bytes / 1024 / 1024).toFixed(1)} MB (${gb(bytes)})`);
console.log(`next: cd into the bundle, git init + commit, create the repo (private), push`);
