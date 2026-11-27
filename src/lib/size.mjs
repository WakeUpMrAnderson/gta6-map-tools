// Exact sizes for maps not yet mirrored to disk (BACKLOG section 4).
//
// The old per-location estimate (1.5 MB + 75 KB/location) missed by 9-12x --
// Caribbean Sea 12.5 MB estimated vs 110.5 MiB actual, Kiyomizu-dera 8.25 MB vs
// 93.0 MiB -- because media bytes per location are statistically unpredictable
// across games (43 KB/loc on hollow-knight vs 350-450 KB/loc on photo-realistic
// maps). This module replaces the estimate with the exact-or-nothing rule: a
// size is shown only when a CDN census measured it, never extrapolated.
import { readFile, mkdir } from 'node:fs/promises';
import { outPath } from './paths.mjs';
import path from 'node:path';
import { writeFileAtomic } from './atomic.mjs';

export const SIZE_INDEX_PATH = outPath('viewer', 'size-index.json');

// Per-map cost of the data + viewer payloads (map-data.json, pins.json,
// regions.json, the overlay payload, marker sheets) that no CDN census can
// see -- they exist only after mirroring. Measured 2026-10-23 as
// dirBytes(out/data/<map>) + dirBytes(out/viewer/maps/<map>) on the four fully
// mirrored maps:
//   hollow-knight/hallownest                        1,460,337
//   assassins-creed-freedom-cry/caribbean-sea         233,495
//   onimusha-way-of-the-sword/kiyomizu-dera-temple    192,702
//   onimusha-way-of-the-sword/kyoto-imperial-palace   110,195
// Median = 233,495 (the upper of the four, so the allowance is an observed
// total rather than an interpolated one). At <= 0.4% of any measured map's
// total it is noise; being nonzero is what matters.
export const DATA_ALLOWANCE = 233_495;

// Missing file -> empty index: a first census run must not require a stub.
// ONLY a missing file may read as empty. A corrupt/truncated index (a census
// killed mid-write) must fail loudly here, because census-size.mjs does
// load -> assign one key -> save: silently treating corruption as {} would
// rewrite the file with one key and permanently wipe every other map's
// measured entry, each of which costs a ~3 min live census to rebuild.
export async function loadIndex(file = SIZE_INDEX_PATH) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

// Whole-index write; merging is the caller's job (load, assign the one key,
// save) so a census run never touches another map's entry. The write is
// atomic (lib/atomic.mjs) because a census killed mid-write (gate timeout,
// Ctrl-C) must never leave truncated JSON at the real path: that truncation
// is exactly the corruption loadIndex now refuses to swallow.
export async function saveIndex(index, file = SIZE_INDEX_PATH) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(index, null, 2));
}

/**
 * The exact total one complete census entry stands for.
 *
 * tilesBytes comes from HEAD Content-Length, verified 2026-10-23 byte-equal to
 * the tile file on 68/68 sampled tiles; mediaBytes likewise from the media CDN
 * (HEAD Content-Length == GET body bytes, probed on live kyoto keys). The
 * allowance covers data + viewer payloads that only exist after mirroring.
 */
export function indexTotal(entry) {
  return entry.tilesBytes + entry.mediaBytes + DATA_ALLOWANCE;
}

/**
 * The media URLs one /data payload stands for, or null when the payload shape
 * is unusable.
 *
 * A 200-but-wrong-shape body (the WAF sometimes serves HTML with a 200, or a
 * --media-file may have been saved for the wrong map) must not read as "zero
 * media": urls=[] would sum to mediaBytes=0 and present a tiles-only total as
 * exact, which the exact-or-nothing rule forbids. So any non-array
 * `locations` is null -- the caller writes mediaBytes: null, complete: false,
 * same as the no-payload path. A usable payload with genuinely zero media
 * locations returns [] (a real 0), which is a different thing entirely.
 */
export function mediaUrlsOf(payload) {
  if (!payload || !Array.isArray(payload.locations)) return null;
  return payload.locations
    .map((l) => (l.media ?? [])[0]?.url)
    .filter((u) => typeof u === 'string' && u.startsWith('http'));
}

/**
 * The catalog's size for one map, or null.
 *
 * An incomplete media census yields NO number, never a partial guess: with
 * mediaBytes per location swinging 43 KB -> 450 KB across games, a tiles-only
 * total can be wrong by more than the old heuristic was.
 */
export function catalogSize(entry) {
  return entry && entry.complete ? indexTotal(entry) : null;
}
