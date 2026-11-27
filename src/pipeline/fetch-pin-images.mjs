#!/usr/bin/env node
// Download the pin images referenced by pins.json (media CDN URLs) into
// out/media/<game>/<slug>/<id>.<ext>, so the viewer shows pin art offline.
//
//   node fetch-pin-images.mjs [map-key]   # default: lib/maps.mjs DEFAULT_MAP
//
// build-viewer-data.mjs then rewrites p.img in the payload to the local
// relative path for any image present on disk; missing ones keep the CDN URL
// and the viewer's <img onerror> falls back to the dot marker. Existing files
// (size > 0) are skipped, so this is safe to re-run; 403/404 from the CDN is
// definitive (S3 AccessDenied for absent keys) and is recorded, not retried.
//
// Writes are atomic (.part then rename, lib/atomic.mjs, BACKLOG 3): a run
// killed mid-write used to leave a truncated image at the real path and the
// resume gate trusted it forever. There is deliberately NO magic-byte check on
// pins: the formats legitimately vary (png/jpg/webp/bin), so a sniffed
// signature would false-positive on a valid format and loop re-downloads --
// write-atomicity is what makes truncation-at-write impossible. A zero-byte
// file (an interrupted write from before this change) fails the size>0 gate
// and is re-downloaded, the tile precedent: rejected without a read.
import { mkdir, stat, readFile } from 'node:fs/promises';
import { fetchWithRetry, pmap, progress } from '../lib/http.mjs';
import { getMap, dataDir, mediaDir } from '../lib/maps.mjs';
import { writeFileAtomic } from '../lib/atomic.mjs';

const map = getMap(process.argv[2]);
const pins = JSON.parse(await readFile(`${dataDir(map)}/pins.json`, 'utf8'));

// Extension from the CDN URL's last path segment; .bin only if the URL has
// none, so the viewer's <img> still gets a sniffable type from content. A url
// that does not parse at all returns null: it is not fetchable, so the job is
// dropped and counted (malformed) instead of crashing the run -- new URL
// throws synchronously, and fetchWithRetry would only rethrow it after all
// retries had burned.
const extOf = (url) => {
  try {
    const m = /\.([a-zA-Z0-9]{2,4})(?:$|\?)/.exec(new URL(url).pathname);
    return m ? m[1].toLowerCase() : 'bin';
  } catch {
    return null;
  }
};

let malformed = 0;
const jobs = [];
for (const p of pins.filter((p) => Number.isFinite(p.id) && typeof p.img === 'string' && p.img.startsWith('http'))) {
  const ext = extOf(p.img);
  if (ext === null) {
    malformed++;
    console.error(`malformed img url for pin ${p.id}: ${p.img}`);
    continue;
  }
  jobs.push({ id: p.id, url: p.img, dest: `${mediaDir(map)}/${p.id}.${ext}` });
}

await mkdir(mediaDir(map), { recursive: true });

// Resume gate: size > 0. A zero-byte pin is a dead write, not an image --
// rejected on the stat alone, no read needed (BACKLOG 3's tile precedent).
const already = async (p) => {
  try { return (await stat(p.dest)).size > 0; } catch { return false; }
};

let downloaded = 0, reused = 0, failed = 0;
const started = Date.now();
const results = await pmap(jobs, 6, async (p) => {
  if (await already(p)) { reused++; progress('pin images', downloaded + reused + failed, jobs.length, started); return 'skip'; }
  const r = await fetchWithRetry(p.url);
  if (!r.ok) {
    // 403/404: image genuinely absent upstream. Do not write a file, so
    // build-viewer-data keeps the CDN url and the viewer falls back to a dot.
    failed++;
    progress('pin images', downloaded + reused + failed, jobs.length, started);
    return { id: p.id, status: r.status };
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length === 0) {
    // A 200 with an empty body would write a zero-byte pin that the size>0
    // resume gate rejects on every later run -- a cross-run refetch loop.
    // Treat it like an absent upstream file instead.
    failed++;
    progress('pin images', downloaded + reused + failed, jobs.length, started);
    return { id: p.id, status: '200-empty' };
  }
  await writeFileAtomic(p.dest, buf);
  downloaded++;
  progress('pin images', downloaded + reused + failed, jobs.length, started);
  return 'ok';
});

const errors = results.filter((r) => r && typeof r === 'object');
console.log(`=== ${map.key} pin images ===`);
console.log(`with img:   ${jobs.length + malformed}`);
console.log(`malformed:  ${malformed} (unparseable url, not fetched)`);
console.log(`downloaded: ${downloaded}`);
console.log(`reused:     ${reused} (already on disk)`);
console.log(`absent:     ${failed} ${errors.length ? '(upstream ' + errors.map((e) => `${e.id}:${e.status}`).join(' ') + ')' : ''}`);
console.log(`written:    ${mediaDir(map)}/`);
if (downloaded + reused === 0 && jobs.length > 0) {
  console.log('NOTE: nothing mirrored; run build-viewer-data.mjs to keep CDN urls in the payload.');
}
