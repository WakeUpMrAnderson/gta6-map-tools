#!/usr/bin/env node
// Extend a map's mirror rect to cover content the rect under-measures
// (2026-11-07, user report: blasphemous/cvstodia voids Verify and a
// re-download could not catch). Pins live in a different API than tiles and
// can sit beyond the rect measure's spiral found — a map looks complete
// while whole regions are void, and neither Verify nor a re-download can
// catch it, because both are bounded by the manifest, which is bounded by
// this rect.
//
//   node extend-rect.mjs <map-key> [--dry-run]
//
// Method: the candidate extent is rect ∪ pin bounding box, padded. The
// served region of a mapgenie tile pyramid is RECTANGULAR (every manifest
// to date is a full rectangle), so each edge walks outward one unit at a
// time while the ENTIRE new edge row/col serves (GET, pmap-batched); the
// first partially-served edge stops that direction — the conservative
// choice, since the rect model cannot represent a notch. The result is
// accepted only if all four final edges are fully served, else the run
// refuses without a registry write (a half-served rect would plan
// permanent missing tiles and fail every later verify).
//
// After this runs, the delta is fetched the normal way:
//   node mirror.mjs <key>                # resumable; fetches only new tiles
//   node mirror.mjs --verify <key>
//   node build-viewer-data.mjs <key>     # payload rect/initView follow the registry
//
// Probes only + the registry write; tiles are fetched by mirror.mjs.
import { fetchWithRetry, pmap } from '../lib/http.mjs';
import { TILES_CDN, HEADERS } from '../lib/config.mjs';
import { getMap, manifestPath, dataDir } from '../lib/maps.mjs';
import { lngLatToTile } from '../lib/overlay.mjs';
import { pinCandidateRect } from '../lib/extent.mjs';
import { logWarn } from '../lib/errors.mjs';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../lib/atomic.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const key = args.find((a) => !a.startsWith('--'));
if (!key) {
  console.error('usage: node extend-rect.mjs <map-key> [--dry-run] [--pad=N]');
  process.exit(1);
}
// --pad=N widens the candidate beyond the pin bbox on every side. Default 2:
// the pins bound the meaningful area. Content WITHOUT pins beyond a void
// band (Hyrule's temple strips, measured 2026-11-17: east to x65412, west to
// x65129 while the pin candidate ended at 65406/65161) needs a bigger pad --
// the edge walk stays the safety net, stopping at the first partially-served
// edge no matter how large the candidate is.
const padArg = args.find((a) => a.startsWith('--pad='));
const PAD = padArg ? Math.max(2, Math.min(400, Number(padArg.slice(6)) || 2)) : 2;

const map = getMap(key);
const zoom = map.zoomMax;
const manifest = JSON.parse(await readFile(manifestPath(map), 'utf8'));
const rect = manifest.rect;
// pins.json carries the API's lat/lng; the payload builder converts with
// lngLatToTile at zoomMax -- the identical conversion here, so the extent
// covers exactly the tiles the drawn pins sit on.
const pins = (JSON.parse(await readFile(dataDir(map) + '/pins.json', 'utf8')))
  .filter((p) => Number.isFinite(p.lng) && Number.isFinite(p.lat))
  .map((p) => {
    const t = lngLatToTile(p.lng, p.lat, zoom);
    return { x: Math.floor(t.x), y: Math.floor(t.y) };
  });
if (!pins.length) {
  console.error(`no pins with lng/lat in ${key}/pins.json — nothing to extend toward`);
  process.exit(1);
}

// The candidate formula lives in lib/extent.mjs (shared with measure.mjs's
// pin-driven extent expansion) -- the east/south bounds keep the shipped
// off-by-design quirk (max(rectEdge + 1, maxPin) - 1 + pad) verbatim; its
// parity is pinned against the measured Hyrule numbers in test/extent.test.mjs.
const cand = pinCandidateRect(rect, pins, PAD);
console.log(`rect @z${zoom}: x${rect.minX}..${rect.maxX} y${rect.minY}..${rect.maxY}`);
console.log(`cand @z${zoom}: x${cand.minX}..${cand.maxX} y${cand.minY}..${cand.maxY} (rect + ${pins.length} pins + pad ${PAD})`);

// GET, not HEAD: the CDN 403s absent keys and WAF-denies bad requests with
// the same status, and both count as "not served" for an edge. The UA/
// Referer headers are mandatory — the site 403s requests without them
// (config.mjs IFW-U01), which is what poisoned the first investigation.
const served = async (x, y) => {
  const set = map.tileSets[0];
  const path = map.axis === 'xy'
    ? `${set}/${zoom}/${x}/${y}.jpg`
    : `${set}/${zoom}/${y}/${x}.jpg`;
  const r = await fetchWithRetry(TILES_CDN + path, { method: 'GET' });
  return r.status === 200;
};

// Edge walk: extend one unit at a time — a fully served new edge row/col
// moves the extent out; the walk STOPS at the candidate boundary (the pins
// bound the meaningful area: the /games/ bucket serves far beyond content,
// so an unbounded 403-walk never terminates) and at the first
// partially-served edge.
const extent = { ...rect };
for (const edge of ['north', 'south', 'west', 'east']) {
  const target = edge === 'north' ? cand.minY : edge === 'south' ? cand.maxY
    : edge === 'west' ? cand.minX : cand.maxX;
  let steps = 0;
  while (true) {
    const probe = edge === 'north' ? { fixed: extent.minY - 1, kind: 'row' }
      : edge === 'south' ? { fixed: extent.maxY + 1, kind: 'row' }
      : edge === 'west' ? { fixed: extent.minX - 1, kind: 'col' }
      : { fixed: extent.maxX + 1, kind: 'col' };
    const [from, to] = probe.kind === 'row'
      ? [extent.minX, extent.maxX]
      : [extent.minY, extent.maxY];
    const coords = [];
    for (let v = from; v <= to; v++) {
      coords.push(probe.kind === 'row' ? { x: v, y: probe.fixed } : { x: probe.fixed, y: v });
    }
    const results = await pmap(coords, async (c) => ({ ...c, ok: await served(c.x, c.y) }), 8);
    const bad = results.filter((r) => !r.ok).length;
    if (bad > 0) {
      console.log(`edge ${edge}: stopped after ${steps} unit(s) — ${bad}/${results.length} unserved at ${probe.kind} ${probe.fixed}`);
      break;
    }
    if (edge === 'north') extent.minY--;
    if (edge === 'south') extent.maxY++;
    if (edge === 'west') extent.minX--;
    if (edge === 'east') extent.maxX++;
    steps++;
    const reached = edge === 'north' ? extent.minY <= target : edge === 'south' ? extent.maxY >= target
      : edge === 'west' ? extent.minX <= target : extent.maxX >= target;
    if (reached) {
      console.log(`edge ${edge}: reached the candidate boundary after ${steps} unit(s)`);
      break;
    }
  }
  if (steps === 0) console.log(`edge ${edge}: already covered`);
}

// Final acceptance: all four edges of the resulting extent fully served.
let refused = false;
for (const edge of ['north', 'south', 'west', 'east']) {
  const fixed = edge === 'north' ? extent.minY : edge === 'south' ? extent.maxY
    : edge === 'west' ? extent.minX : extent.maxX;
  const [from, to] = edge === 'north' || edge === 'south'
    ? [extent.minX, extent.maxX]
    : [extent.minY, extent.maxY];
  const coords = [];
  for (let v = from; v <= to; v++) {
    coords.push(edge === 'north' || edge === 'south' ? { x: v, y: fixed } : { x: fixed, y: v });
  }
  const results = await pmap(coords, async (c) => ({ ...c, ok: await served(c.x, c.y) }), 8);
  const bad = results.filter((r) => !r.ok).length;
  if (bad > 0) {
    refused = true;
    console.error(`REFUSED: the extended ${edge} edge has ${bad}/${results.length} unserved tiles — the served region is not rectangular here; no registry write.`);
    await logWarn('extend-rect', `extension refused: ${edge} edge has ${bad}/${results.length} unserved tiles — no registry write`, { key });
  }
}
if (refused) process.exit(1);

const area = (r) => (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
console.log(`extended @z${zoom}: x${extent.minX}..${extent.maxX} y${extent.minY}..${extent.maxY}`);
console.log(`area: ${area(rect)} -> ${area(extent)} top-zoom tiles (delta ${area(extent) - area(rect)}, pyramid ~x1.33)`);
if (dryRun) {
  console.log('dry-run: registry not written');
  process.exit(0);
}
map.rect = extent;
const reg = JSON.parse(await readFile('src/lib/maps.generated.json', 'utf8'));
reg[key] = map;
await writeFileAtomic('src/lib/maps.generated.json', JSON.stringify(reg, null, 2));
console.log(`registry updated for ${key} — next: node mirror.mjs ${key} (delta), then --verify, then build-viewer-data`);
