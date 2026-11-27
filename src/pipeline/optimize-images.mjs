#!/usr/bin/env node
// Convert mirrored pin images to WebP (BACKLOG 6, the compression-proposal
// question). Walks out/media/<game>/<slug>/ and re-encodes every png/jpg/jpeg
// pin as <id>.webp at quality 80 -- the one measured win in that proposal:
// pin images are almost entirely PNG and 30-49 MB per downloaded map, and
// quality-80 WebP typically saves 70-80% of it, roughly a third of the whole
// archive. Tiles (already JPEG at ~3 KB) and the JSON payloads are untouched
// on purpose: lossy-WebP-ing them would break the mirror's resumability for
// savings that do not pay for it, and gzip on sub-1 MB JSON is pointless.
//
//   node optimize-images.mjs [--dry-run] [--keep] [map-key ...]
//   # map keys are '<game>/<slug>'; default: every map present under out/media
//
// The conversion ladder (2026-11-06; the measured evidence lives in
// lib/icc.mjs and probes/icc-canvas-equivalence.mjs):
// - Refuse, don't handle, what no route can convert faithfully: an EXIF
//   Orientation other than 1 (the browser renders the source rotated, webp
//   strips EXIF) and a non-sRGB colour space (CMYK especially -- sharp's
//   profile handling there is documented-buggy). Refusals count skippedUnsafe,
//   print path + reason to stderr, and keep the original exactly as it was.
// - STRIP route (untagged webp, the one interpretation every renderer
//   agrees on): sources with no profile at all, plus sources whose profile
//   lib/icc.mjs recognizes as the empirically browser-verified c2
//   sRGB-equivalent shape (the 524-byte profile every Streets-of-Paris pin
//   carries; Chrome renders it pixel-identical to untagged).
// - KEEP route (keepIccProfile): every other profile -- Display-P3, unknown
//   vendor curves, anything we failed to parse. sharp transforms no pixels
//   on re-encode and libvips copies the profile byte-identically into the
//   WebP ICCP chunk (both measured), so the browser interprets the result
//   exactly as it interpreted the source; nothing about the profile needs
//   proving, only preserving. Counted in the record as convertedKeep.
// - Pixel round-trip before anything is written, every route: the webp is
//   decoded BACK through sharp and must report the source's exact width and
//   height AND per-channel mean *signed* error within +-1 of the source's
//   raw values. Lossy quantization noise is symmetric (measured |mean| <=
//   0.35 on real pins at q80) while any unwanted colour transform shifts
//   whole channels by tens, so the bound catches a future sharp/libvips
//   that starts transforming pixels -- the failure degrades to a refusal,
//   never to a silent recolour.
// - Replace only when the webp buffer is STRICTLY smaller than the source. A
//   webp that came out bigger (tiny images happen; the keep route pays
//   ~450 bytes for its ICCP chunk) is discarded and counted skippedBigger:
//   the original stays so the payload keeps pointing at it, and it is
//   re-examined on every later run -- that costs one encode attempt per run
//   and never writes anything. The no-op guarantee is about writes and
//   deletions, not about re-planning.
// - The webp is written atomically (lib/atomic.mjs) BEFORE the original is
//   removed, so no kill point can lose both copies. Deleting the original
//   (unless --keep) is safe because these files are CDN mirrors, always
//   re-fetchable with fetch-pin-images.mjs: a later fetch re-run re-downloads
//   the original extension, which a re-run of this script re-converts (when
//   the .webp already survived, that leftover original counts as alreadyDone
//   and both copies stay -- still no write, no delete).
// - Sources that are already .webp are never re-encoded; the summary counts
//   them, together with alreadyDone originals, as alreadyWebp, so the six
//   summary numbers account for every entry the walk found.
//
// The output is machine-parsed (the orchestrator reads it with a regex), so
// stdout carries exactly one line per map,
//
//   MAP <game>/<slug> converted=<n> savedBytes=<n>
//
// and one final line,
//
//   SUMMARY converted=<n> skippedBigger=<n> skippedUnsafe=<n> alreadyWebp=<n> failed=<n> savedBytes=<n>
//
// and nothing else. stderr is the human/progress channel: skipped-unsafe and
// failed lines, plus throttled `PROGRESS <key> <done>/<total> (NN%)` lines
// that the hub's log stream and progress bar consume. --dry-run prints the same shape with converted = planned
// conversions, savedBytes = 0 and skippedUnsafe = 0 (the refusal needs the
// metadata read), writing and deleting nothing. A real run also leaves one
// record per processed map under out/.state/optimize/ (the hub's storage
// drawer reads it); sharp is
// imported dynamically: when it is missing the run prints the install line
// and exits 1, keeping everything else in the repo dependency-free (AGENTS.md
// sanctions sharp for exactly this; package.json pins the exact tested
// version, and the hint says bare `npm install` -- `npm install sharp` would
// resolve latest and float the pin). Strictly sequential: parallel sharp
// workers would buy seconds and cost memory spikes (the round-trip check
// holds two 11 MB raw buffers per 2560x1440 pin).
import path from 'node:path';
import { outPath } from '../lib/paths.mjs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { channelMeanSignedError, conversionAction, listImages, planConversion, recordWorthWriting } from '../lib/images.mjs';
import { extractIcc, recognizeIcc } from '../lib/icc.mjs';

const MEDIA_ROOT = outPath('media');
const RECORD_DIR = outPath('.state', 'optimize');
const QUALITY = 80; // compression-proposal.md's measured sweet spot
const MEAN_DRIFT_LIMIT = 1; // measured lossy noise |mean| <= 0.35; a colour transform scores tens

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const keep = args.includes('--keep');
const keys = [...new Set(args.filter((a) => !a.startsWith('--')))];
const unknownFlags = args.filter((a) => a.startsWith('--') && a !== '--dry-run' && a !== '--keep');
if (unknownFlags.length) {
  console.error(`optimize-images: unknown option(s) ${unknownFlags.join(' ')} -- usage: node optimize-images.mjs [--dry-run] [--keep] [map-key ...]`);
  process.exit(1);
}

let sharp;
try {
  sharp = (await import('sharp')).default;
} catch {
  console.error('optimize-images: sharp is required for the conversion -- run: npm install (package.json pins sharp, the one sanctioned dependency, see AGENTS.md)');
  process.exit(1);
}

// Group the walk by map. The default set is whatever is on disk -- the walk
// is the source of truth here, not the registry, so a map whose media was
// never fetched simply has nothing to convert.
const entries = await listImages(MEDIA_ROOT);
const byMap = new Map();
for (const e of entries) {
  const key = `${e.game}/${e.slug}`;
  if (!byMap.has(key)) byMap.set(key, []);
  byMap.get(key).push(e);
}

// Explicit keys must exist on disk: a typo'd key that silently did nothing
// would look exactly like a successful no-op run.
for (const key of keys) {
  if (!byMap.has(key)) {
    console.error(`optimize-images: no media under out/media for '${key}' -- known: ${[...byMap.keys()].join(', ') || '(none)'}`);
    process.exit(1);
  }
}
const groups = keys.length ? keys.map((k) => [k, byMap.get(k)]) : [...byMap];

let totConverted = 0, totSkippedBigger = 0, totSkippedUnsafe = 0, totAlreadyWebp = 0, totFailed = 0, totSaved = 0;

for (const [key, group] of groups) {
  const { targets, alreadyDone, webpSources } = planConversion(group);
  let converted = 0, saved = 0, failed = 0, skippedBigger = 0, skippedUnsafe = 0, convertedKeep = 0;
  if (!dryRun) {
    // Progress for the hub's log stream, on STDERR: stdout carries exactly
    // the machine-parsed MAP/SUMMARY lines and nothing else, while stderr is
    // already the free-form channel (skipped-unsafe, failed). Throttled to
    // one line per 20 files or 2 s, whichever first, plus a final forced
    // line -- a 1173-file map would otherwise stream nothing for minutes and
    // the hub's log looks hung. The `(NN%)` tail is what runStep's progress
    // regex reads into the map row's bar.
    const total = targets.length;
    let lastEmitDone = -1;
    let lastEmitAt = 0;
    const emitProgress = (force) => {
      const done = converted + skippedBigger + skippedUnsafe + failed;
      if (!total || (!force && done === lastEmitDone)) return;
      if (!force && done - lastEmitDone < 20 && Date.now() - lastEmitAt < 2000) return;
      lastEmitDone = done;
      lastEmitAt = Date.now();
      console.error(`PROGRESS ${key} ${done}/${total} (${Math.round((done / total) * 100)}%)`);
    };
    for (const e of targets) {
      emitProgress(false);
      try {
        const src = await sharp(e.absPath).metadata();
        // Ladder, route selection: refuse what nothing can convert
        // faithfully; otherwise strip (no profile, or the proven c2 shape)
        // or keep (any other profile rides along, byte-identical).
        let profileRecognized = false;
        if (src.hasProfile) {
          const extracted = extractIcc(await readFile(e.absPath));
          profileRecognized = extracted
            ? recognizeIcc(extracted.bytes).ok
            : false; // unreadable: not the proven shape, so keep the tag
        }
        const action = conversionAction(src, profileRecognized);
        if (action.action === 'refuse') {
          skippedUnsafe++;
          console.error(`skipped-unsafe: ${e.absPath} (${action.reason})`);
          continue;
        }
        let img = sharp(e.absPath).webp({ quality: QUALITY });
        if (action.action === 'keep') img = img.keepIccProfile();
        const buf = await img.toBuffer();
        // Ladder, verification: decode the webp back and require the
        // source's exact dimensions plus symmetric lossy noise only.
        // Any systematic per-channel drift means the encoder did something
        // to the pixels -- refuse the replacement, keep the original.
        const back = await sharp(buf).metadata();
        const srcRaw = await sharp(e.absPath).raw().toBuffer({ resolveWithObject: true });
        const backRaw = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
        if (back.width !== srcRaw.info.width || back.height !== srcRaw.info.height) {
          skippedUnsafe++;
          console.error(`skipped-unsafe: ${e.absPath} (round-trip size mismatch: ${srcRaw.info.width}x${srcRaw.info.height} became ${back.width}x${back.height})`);
          continue;
        }
        const drift = channelMeanSignedError(srcRaw.data, backRaw.data, srcRaw.info.channels);
        if (!drift || drift.some((v) => Math.abs(v) > MEAN_DRIFT_LIMIT)) {
          skippedUnsafe++;
          console.error(`skipped-unsafe: ${e.absPath} (pixel round-trip drift ${drift ? drift.map((v) => v.toFixed(2)).join('/') : 'buffers disagree'})`);
          continue;
        }
        if (buf.length < e.size) {
          await writeFileAtomic(path.join(path.dirname(e.absPath), `${e.id}.webp`), buf);
          if (!keep) await rm(e.absPath);
          converted++;
          if (action.action === 'keep') convertedKeep++;
          saved += e.size - buf.length;
        } else {
          // Bigger than the source: discard the buffer, keep the original,
          // and re-examine it on the next run.
          skippedBigger++;
        }
      } catch (err) {
        failed++;
        console.error(`failed: ${e.absPath} (${err.message})`);
      }
    }
    emitProgress(true);
  }
  const convertedN = dryRun ? targets.length : converted;
  const savedN = dryRun ? 0 : saved;
  totConverted += convertedN;
  totSkippedBigger += skippedBigger;
  totSkippedUnsafe += skippedUnsafe;
  totAlreadyWebp += webpSources.length + alreadyDone.length;
  totFailed += failed;
  totSaved += savedN;
  if (!dryRun && recordWorthWriting({ converted, skippedBigger, skippedUnsafe, failed })) {
    // One record per processed map, overwritten each run that did something:
    // the hub's storage drawer reads these to show what conversion saved per
    // map. A no-op re-run leaves the prior record alone (see
    // recordWorthWriting) -- --dry-run writes nothing because its numbers
    // are planned, not measured.
    const recordPath = path.join(RECORD_DIR, key.replaceAll('/', '__') + '.json');
    await mkdir(RECORD_DIR, { recursive: true });
    await writeFileAtomic(recordPath, JSON.stringify({ converted, convertedKeep, skippedBigger, skippedUnsafe, failed, savedBytes: saved, at: new Date().toISOString() }, null, 2) + '\n');
  }
  console.log(`MAP ${key} converted=${convertedN} savedBytes=${savedN}`);
}

console.log(`SUMMARY converted=${totConverted} skippedBigger=${totSkippedBigger} skippedUnsafe=${totSkippedUnsafe} alreadyWebp=${totAlreadyWebp} failed=${totFailed} savedBytes=${totSaved}`);
