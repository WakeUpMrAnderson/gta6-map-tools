#!/usr/bin/env node
// Census one map's exact size over the CDNs, without mirroring it (BACKLOG
// section 4). Replaces the per-location estimate, which missed by 9-12x
// (Caribbean Sea 12.5 MB estimated vs 110.5 MiB actual) because media bytes
// per location are statistically unpredictable across games.
//
//   node census-size.mjs <registry-map-key> [--force]
//   node census-size.mjs --entry <file.json> --key <game>/<slug> [--force]
//       [--media-file <saved.json>]
//
// The --entry form takes a MAPS-shaped ad-hoc entry (rect/zoomMin/zoomMax/
// tileSets/tilePath) for a map measured but deliberately not yet registered in
// lib/maps.mjs -- registry changes are a human act, so the census must accept
// the un-registered too.
//
// The measurement core (HEAD policy, id resolver, tiles/media censuses, the
// generalized plan builder) lives in lib/sweep.mjs, shared with measure-all.mjs
// -- the one-time sweep over the unmirrored sitemap maps. This CLI's flags,
// output lines and exit semantics are unchanged by that promotion (pinned by
// test/sweep.test.mjs: planJobs over a normalized registry map is
// byte-identical to buildPlan).
//
// Exactness rules, from measurements of 2026-10-23:
// - Tiles: HEAD every tile in the plan. The tiles CDN's HEAD
//   Content-Length is byte-equal to the tile file (verified 68/68 sampled
//   tiles); a sustained ~34 HEAD/s at CONCURRENCY=16 with zero errors. 403/404
//   is S3 AccessDenied for an absent key -- definitive, NOT a block -- so it
//   contributes 0 bytes. Anything else, or a network error, retries -- up to 3
//   attempts per URL with 1s/2s/4s backoff and an explicit 30s timeout per
//   attempt (Node fetch has no default one; a bare fetch can hang the census) --
//   and then counts as an error; >1% errors exits 1 WITHOUT writing.
//   Honest failure beats a wrong number.
// - Media: GET /api/v1/maps/<id>/data, then HEAD every
//   locations[].media[0].url that starts with http, same status rules. HEAD on
//   the media CDN was probed live this same day: 200 with Content-Length equal
//   to the GET body bytes on existing kyoto keys, 403 on an absent key. (The
//   old comment in build-catalog.mjs that media 403s HEAD is stale for
//   /storage/media/ keys.) The data API itself is the one endpoint the main
//   site's WAF refuses for Node (HTTP 701 in fetch-data.mjs's observation, 403
//   in both 2026-10-23 census runs), so the media source falls back to the
//   map's own saved payload out/data/<game>/<slug>/map-data.json -- written
//   verbatim by fetch-data.mjs, i.e. the same artifact as a browser-captured
//   --media-file -- before ever writing mediaBytes: null, complete: false.
//   Never a guessed media total.
import { readFile } from 'node:fs/promises';
import { DATA_ALLOWANCE, loadIndex, saveIndex, indexTotal } from '../lib/size.mjs';
import { getMap } from '../lib/maps.mjs';
import { censusMedia, censusTiles, normalizeRegistryMap, planJobs } from '../lib/sweep.mjs';

// Census pacing -- WHY 43 and not the transport default 16 (lib/config.mjs),
// measured 2026-10-24 across two failed gate rounds: this CLI must finish a
// live census before the environment kills long proxied runs (four silent
// exit-127 terminations of healthy censuses at 37s/66.1s/~196s/200.4s -- the
// 200.4s run was 55.5% done at 12.1 HEAD/s, the ~196s one 96.1% done at 21.1
// HEAD/s with zero errors; no WER/Defender/power/service trace, the proxy
// process itself up the whole time, and a no-network 215s sleeper survives,
// so the kill targets sustained proxied network load, not lifetime). The
// census is latency-bound and the session proxy's per-request latency ranged
// 0.5s (2026-10-23, when 5461 tiles censused at 27-31 HEAD/s) to 2.3s across
// 2026-10-24; measured today through the proxy: conc 16 -> 8.4-12.1 HEAD/s,
// 32 -> 16.5-19.1, 40 -> 21.1 sustained, 48 -> 24.5 burst and 34-42 after a
// stall wave recovered. Rate ~ concurrency/latency, so every in flight
// counts: 43 holds ~23-37 HEAD/s across the observed range -> ~120-190s for
// kyoto's 4371 tiles.
// 43 is also the ceiling the >1% error rule sets for kyoto: one proxy stall
// wave errors ~everything in flight (measured: a whole first wave of 48,
// recovered in ~35s, zero crashes -- the bounded retries absorb it), and
// 43 errors on 4371 tiles is 0.98%, inside the rule; 48 would be 1.1% and
// refuse the entry. censusConcurrency() enforces that bound at every plan
// size (floor(plan x 1%)); errors that fit under 1% contribute 0 bytes and
// the entry still writes.
const CENSUS_CONCURRENCY = 43;
const censusConcurrency = (planned) =>
  Math.max(1, Math.min(CENSUS_CONCURRENCY, Math.floor(planned * 0.01)));

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const entryFile = flag('--entry');
const mediaFile = flag('--media-file');
const keyOpt = flag('--key');
const force = argv.includes('--force');
const key = entryFile
  ? keyOpt
  : argv.find((a) => !a.startsWith('--') && a !== entryFile && a !== mediaFile && a !== keyOpt);

if (!key) {
  console.error('usage: node census-size.mjs <registry-map-key> [--force]\n' +
    '       node census-size.mjs --entry <file.json> --key <game>/<slug> [--force] [--media-file <saved.json>]');
  process.exit(1);
}

const map = normalizeRegistryMap(entryFile
  ? await (async () => {
      const entry = JSON.parse(await readFile(entryFile, 'utf8'));
      for (const f of ['rect', 'zoomMin', 'zoomMax', 'tileSets', 'tilePath']) {
        if (!entry[f]) {
          console.error(`--entry file is missing '${f}' -- it must be MAPS-shaped`);
          process.exit(1);
        }
      }
      const [game, slug] = key.split('/');
      return { key, game, slug, ...entry };
    })()
  : getMap(key));

const index = await loadIndex();
if (!force && index[key]) {
  const e = index[key];
  console.log(`${key}: already censused (${e.totalBytes} bytes, complete=${e.complete}, countedAt=${e.countedAt}); use --force to re-run`);
  process.exit(0);
}

const planned = planJobs(map).length;
console.log(`census: ${key} (${planned} planned tiles)`);
const tiles = await censusTiles(map, { concurrency: censusConcurrency(planned) });

if (tiles.total === 0) {
  console.error('census: buildPlan produced 0 tiles -- refusing to write an empty entry');
  process.exit(1);
}
if (tiles.errors > tiles.total * 0.01) {
  console.error(`census: ${tiles.errors} of ${tiles.total} tiles failed after retries (>1%) -- NOT writing an entry`);
  process.exit(1);
}
if (tiles.errors > 0) {
  console.log(`census: ${tiles.errors} tiles failed after retries (<=1%); they contribute 0 bytes`);
}

const media = await censusMedia(map, { mediaFile, concurrency: CENSUS_CONCURRENCY });

const entry = {
  tilesBytes: tiles.tilesBytes,
  tileCount: tiles.total,
  absentTiles: tiles.absentTiles,
  mediaBytes: media.mediaBytes,
  mediaCount: media.mediaCount,
  dataAllowance: DATA_ALLOWANCE,
  totalBytes: tiles.tilesBytes + (media.mediaBytes ?? 0) + DATA_ALLOWANCE,
  complete: media.mediaComplete && media.mediaBytes !== null,
  countedAt: new Date().toISOString(),
};
index[key] = entry;
await saveIndex(index);

console.log(`=== ${key} census ===`);
console.log(`tiles:  ${entry.tilesBytes} bytes over ${entry.tileCount} planned (${entry.absentTiles} absent)`);
console.log(`media:  ${entry.mediaBytes === null ? 'unmeasured (complete=false)' : `${entry.mediaBytes} bytes over ${entry.mediaCount} urls`}`);
console.log(`total:  ${entry.totalBytes} bytes (incl. data allowance ${DATA_ALLOWANCE})`);
console.log(`index:  out/viewer/size-index.json [${key}] complete=${entry.complete}`);
if (entry.complete) console.log(`catalog total: ${indexTotal(entry)} bytes`);
