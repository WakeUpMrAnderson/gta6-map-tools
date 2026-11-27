// Enumerate and download a registered map's tile pyramid.
//
// Deliberately simple: the coverage rectangle is a verified constant per map
// (lib/maps.mjs), so we compute the tile list instead of probing for it.
import { mkdir, writeFile, rename, stat, open } from 'node:fs/promises';
import path from 'node:path';
import { CONCURRENCY, HEADERS, RETRIES, TILES_CDN } from './config.mjs';
import { pmap, progress } from './http.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Every tile we intend to have for one registered map entry.
 *
 * The rect at zoomMax is the verified rectangle; each lower zoom is that
 * rectangle right-shifted, which is how slippy-map pyramids nest. We never
 * convert lat/lng to tile coords ourselves. The URL segment order is PER MAP:
 * the site's own template keys some maps {z}/{y}/{x} and others {z}/{x}/{y}
 * (caribbean-sea is xy, every other registered map yx; measured from the pages
 * 2026-10-24), so the registry carries `axis` and the path segments follow it.
 * A mirror built with the wrong order silently transposes the whole map --
 * see knowledge/bugs-and-fixes.md (the transposed caribbean).
 */
export function buildPlan(map) {
  const jobs = [];
  const xy = map.axis === 'xy';
  for (const set of map.tileSets) {
    for (let z = map.zoomMin; z <= map.zoomMax; z++) {
      const shift = map.zoomMax - z;
      const minX = map.rect.minX >> shift;
      const maxX = map.rect.maxX >> shift;
      const minY = map.rect.minY >> shift;
      const maxY = map.rect.maxY >> shift;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const seg = xy ? `${z}/${x}/${y}` : `${z}/${y}/${x}`;
          jobs.push({ set, z, x, y, remote: `${map.tilePath}/${set}/${seg}.jpg` });
        }
      }
    }
  }
  return jobs;
}

/**
 * Download the plan. Resumable: existing files are skipped, and writes are
 * atomic (.part then rename) so an interrupted run cannot leave a truncated
 * JPEG that a later run would trust.
 */
export async function downloadPlan(outDir, jobs, { concurrency = CONCURRENCY, sizes } = {}) {
  await mkdir(outDir, { recursive: true });
  const stats = { total: jobs.length, saved: 0, skipped: 0, absent: 0, bytes: 0 };
  const failures = [];
  const t0 = Date.now();
  let done = 0;

  const results = await pmap(jobs, concurrency, async (job) => {
    const dest = path.join(outDir, job.remote);
    // `sizes` is the manifest's { [remote]: bytes }. A complete JPEG with the
    // wrong byte count is a wrong file, not a whole one, so the gate refetches
    // it and the write below replaces it atomically.
    if (await onDiskComplete(dest, sizes?.[job.remote])) {
      stats.skipped++;
    } else {
      let res = null;
      for (let attempt = 1; attempt <= RETRIES; attempt++) {
        try {
          // Node's fetch has no default timeout, so this is the only thing
          // stopping a dead connection from stalling the worker forever (the
          // same bound fetchWithRetry uses); the retry loop below is the
          // handler for the resulting throw.
          res = await fetch(`${TILES_CDN}${job.remote}`, { headers: HEADERS, signal: AbortSignal.timeout(60_000) });
        } catch {
          res = null;
        }
        if (!res) {
          await sleep(400 * attempt);
          continue;
        }
        // 403 = S3 says the key does not exist. Definitive, so never retry it.
        // 5xx is worth another go.
        if (res.status !== 403 && res.status < 500) break;
        await res.arrayBuffer().catch(() => {});
        res = null;
        await sleep(400 * attempt);
      }

      if (!res) {
        failures.push(`${job.remote} -> network/5xx`);
      } else if (res.status === 403) {
        stats.absent++;
        await res.arrayBuffer().catch(() => {});
      } else if (res.status !== 200) {
        failures.push(`${job.remote} -> ${res.status}`);
        await res.arrayBuffer().catch(() => {});
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        if (!isCompleteJpeg(buf)) {
          failures.push(`${job.remote} -> not a complete JPEG (${buf.length} bytes)`);
        } else {
          await mkdir(path.dirname(dest), { recursive: true });
          await writeFile(`${dest}.part`, buf);
          await rename(`${dest}.part`, dest);
          stats.saved++;
          stats.bytes += buf.length;
        }
      }
    }
    done++;
    if (done % 25 === 0 || done === jobs.length) progress('tiles', done, jobs.length, t0);
  });

  // pmap() traps a per-item throw into {__error}. Swallowing it made a broken
  // tile look like a finished one (saved=0 skipped=0 failed=0), so surface it.
  results.forEach((r, i) => {
    if (r && r.__error) failures.push(`${jobs[i].remote} -> ${r.__error.message || r.__error}`);
  });

  return { ...stats, failed: failures, ms: Date.now() - t0 };
}

/**
 * True when `buf` is a complete JPEG: SOI (FF D8) at the front and EOI
 * (FF D9) at the back. A truncated download keeps its SOI, so checking only
 * the first two bytes cannot tell a whole tile from a severed one.
 */
export function isCompleteJpeg(buf) {
  const n = buf.length;
  return n >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[n - 2] === 0xff && buf[n - 1] === 0xd9;
}

/**
 * The stat-and-markers probe behind both the resume gate and verifyDisk: does
 * the file exist, how big is it, and does it carry a complete JPEG frame?
 * Reads only the 2-byte head and the 2-byte tail, so the check is a real
 * integrity test at constant cost instead of a full read per tile -- verifyDisk
 * runs after every mirror run, and re-reading the whole archive to trust a
 * handful of tiles is exactly the cost being avoided. A file too short to hold
 * both markers reports complete: false; a failed stat reports absent. A failed
 * open or read still throws, as it did from every caller before this was
 * shared.
 */
export async function jpegFrameOnDisk(dest) {
  let size;
  try {
    size = (await stat(dest)).size;
  } catch {
    return { absent: true };
  }
  if (size < 4) return { absent: false, size, complete: false };
  const fh = await open(dest, 'r');
  try {
    const head = Buffer.alloc(2);
    const tail = Buffer.alloc(2);
    await fh.read(head, 0, 2, 0);
    await fh.read(tail, 0, 2, size - 2);
    return {
      absent: false,
      size,
      complete: head[0] === 0xff && head[1] === 0xd8 && tail[0] === 0xff && tail[1] === 0xd9,
    };
  } finally {
    await fh.close();
  }
}

/**
 * The resume gate: is the tile already on disk AND whole?
 *
 * With `expectedSize` (the manifest's recorded byte count) the stat size must
 * equal it: the stat is already read, so the check is one comparison, and a
 * complete JPEG with the wrong byte count is a wrong file (replaced or
 * half-rewritten by something else), not a whole one.
 */
export async function onDiskComplete(dest, expectedSize) {
  const probe = await jpegFrameOnDisk(dest);
  if (probe.absent) return false;
  if (expectedSize !== undefined && probe.size !== expectedSize) return false;
  return probe.complete;
}

/**
 * Check the plan against what is actually on disk.
 *
 * Existence alone is not verification: a truncated or zero-byte file from an
 * interrupted run, or a `.part` renamed over a good tile, is invisible to an
 * existence check and would be skipped forever by the resumable download. A tile
 * counts as present only when it carries a complete JPEG frame AND (no
 * recorded size OR the disk size equals the manifest's recorded size).
 *
 * `sizes` (the manifest's { [remote]: bytes }) is optional: no recorded size
 * means no size check. A size mismatch is a THIRD category, separate from
 * corrupt, because the operator response differs -- corrupt may be disk rot
 * (not a complete JPEG), while a sizeMismatch is a complete JPEG with the
 * wrong byte count, i.e. the file was replaced by different content the EOI
 * check alone cannot see.
 *
 * Returns the full `sizes` map for present-and-whole files so the caller can
 * record it back into the manifest (only whole files get an entry).
 */
export async function verifyDisk(outDir, jobs, { sizes } = {}) {
  const missing = [];
  const corrupt = [];
  const sizeMismatch = [];
  const recordedSizes = {};
  let bytes = 0;
  let present = 0;
  for (const job of jobs) {
    const dest = path.join(outDir, job.remote);
    const probe = await jpegFrameOnDisk(dest);
    if (probe.absent) {
      missing.push(job.remote);
      continue;
    }
    // Precedence is deliberate and pinned by tests: a file that is BOTH
    // incomplete and wrong-sized lands in `corrupt`, because "not a whole
    // JPEG" is the defect you can see before you even compare sizes.
    if (!probe.complete) {
      corrupt.push(job.remote);
      continue;
    }
    const expected = sizes?.[job.remote];
    if (expected !== undefined && probe.size !== expected) {
      sizeMismatch.push(job.remote);
      continue;
    }
    present++;
    bytes += probe.size;
    recordedSizes[job.remote] = probe.size;
  }
  return {
    expected: jobs.length,
    present,
    missingCount: missing.length,
    corruptCount: corrupt.length,
    sizeMismatchCount: sizeMismatch.length,
    missing: missing.slice(0, 20),
    corrupt: corrupt.slice(0, 20),
    sizeMismatch: sizeMismatch.slice(0, 20),
    sizes: recordedSizes,
    bytes,
  };
}