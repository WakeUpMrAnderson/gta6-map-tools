#!/usr/bin/env node
// Geographic ground-truth check: is the mirrored pyramid oriented the way the
// CDN serves it?
//
//   node src/pipeline/check-ground-truth.mjs <game>/<slug>
//
// The trap this guards against (measured 2026-11-28, the GTA 6 axis bug): a
// SQUARE rect verifies 100% even when every URL is transposed -- each
// transposed key still lands inside the rect and returns a real (mirrored)
// tile. VERIFY-SUMMARY cannot see it; only GEOGRAPHY can. This check fetches
// ONE live CDN tile at the registry axis's URL shape for a pin known to sit
// on land and byte-compares it with the local file. MISMATCH = the mirror is
// transposed (axis flipped in the registry), not missing.
//
// Pure comparison logic lives in lib/ground-truth.mjs (unit-tested, injectable
// fetch); this shell resolves the registry + reads the disk.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { getMap, dataDir } from '../lib/maps.mjs';
import { outPath } from '../lib/paths.mjs';
import { fetchWithRetry } from '../lib/http.mjs';
import { lngLatToTile } from '../lib/overlay.mjs';
import { groundTruthUrl, compareTileBytes } from '../lib/ground-truth.mjs';

const key = process.argv[2];
if (!key || !key.includes('/')) {
  console.error('usage: node src/pipeline/check-ground-truth.mjs <game>/<slug>');
  process.exit(1);
}
const map = getMap(key);

// The probe: the pin whose tile is nearest the rect centre -- interior pins
// sit on real imagery in a correctly-oriented mirror, never void.
const pins = JSON.parse(await readFile(`${dataDir(map)}/pins.json`, 'utf8'));
const cx = (map.rect.minX + map.rect.maxX + 1) / 2;
const cy = (map.rect.minY + map.rect.maxY + 1) / 2;
const z = map.zoomMax;
let mid = null, tx = 0, ty = 0, best = Infinity;
for (const p of pins) {
  const { x, y } = lngLatToTile(Number(p.lng), Number(p.lat), z);
  const fx = Math.floor(x), fy = Math.floor(y);
  const d = Math.hypot(fx - cx, fy - cy);
  if (d < best) { best = d; mid = p; tx = fx; ty = fy; }
}
if (!mid) { console.error('no pins in pins.json -- run fetch-data first'); process.exit(1); }

const set = map.tileSets[0];
const remote = `${map.tilePath}/${set}/${z}/${map.axis === 'xy' ? `${tx}/${ty}` : `${ty}/${tx}`}.jpg`;
const localPath = outPath('tiles', remote);
const url = groundTruthUrl(remote);

const localBuf = await readFile(localPath).catch(() => null);
if (!localBuf) {
  console.error(`GROUND-TRUTH FAIL: local tile missing at ${remote} (plan/path mismatch)`);
  process.exit(1);
}
const r = await fetchWithRetry(url);
if (r.status !== 200) {
  console.error(`GROUND-TRUTH INCONCLUSIVE: CDN answered ${r.status} for ${url}`);
  process.exit(1);
}
const remoteBuf = Buffer.from(await r.arrayBuffer());
const verdict = compareTileBytes(localBuf, remoteBuf);
console.log(`probe: ${set} z${z} tile (x${tx}, y${ty}) for pin ${mid.id} (${mid.title})`);
console.log(`local ${localBuf.length} B md5 ${createHash('md5').update(localBuf).digest('hex').slice(0, 8)}…`);
console.log(`live  ${remoteBuf.length} B md5 ${createHash('md5').update(remoteBuf).digest('hex').slice(0, 8)}…`);
console.log(verdict.ok
  ? `GROUND-TRUTH OK: the mirror is byte-identical to the CDN at the ${map.axis} URL shape.`
  : 'GROUND-TRUTH MISMATCH: the local pyramid does not match the CDN at this URL shape -- the registry axis is probably flipped (transposed mirror).');
process.exitCode = verdict.ok ? 0 : 1;
