// Pure helpers for the pin-image WebP conversion (BACKLOG 6,
// optimize-images.mjs). Zero dependencies and deliberately NO sharp import:
// everything here is name-, stat- or byte-based (conversionAction() takes
// the metadata object and a recognition verdict as plain arguments), so the
// test suite (which must stay dependency-free and under a second) can
// exercise the real logic against tiny fixtures instead of stubbing the
// converter.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

// The extensions that count as pin images. fetch-pin-images.mjs writes
// png/jpg/jpeg (and .bin when the CDN URL carries no extension); .bin files
// are not decodable images and are ignored here, as is anything else.
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp']);

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// Walk <mediaRoot>/<game>/<slug>/<id>.<ext> -- exactly the two directory
// levels fetch-pin-images.mjs writes (lib/maps.mjs mediaDir()). A missing
// media root yields [] rather than a throw: a fresh clone has no out/media at
// all, and "nothing to convert" is the honest answer, not an error. Files at
// any other depth (a stray image directly under <game>/, a nested directory
// inside <slug>/) do not match the layout and are skipped. `id` is the
// filename stem as a string -- the disk cannot know that pins.json ids are
// numeric, and the stem is the lossless form (Number(id) recovers the number
// when the stem is one). Entries are sorted by game/slug/id so a walk is
// reproducible regardless of the OS readdir order.
export async function listImages(mediaRoot) {
  let games;
  try {
    games = await readdir(mediaRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const entries = [];
  for (const game of games.sort(byName)) {
    if (!game.isDirectory()) continue;
    const gameDir = path.join(mediaRoot, game.name);
    let slugs;
    try {
      slugs = await readdir(gameDir, { withFileTypes: true });
    } catch {
      continue; // raced away mid-walk: skip it, never fail the whole run
    }
    for (const slug of slugs.sort(byName)) {
      if (!slug.isDirectory()) continue;
      const slugDir = path.join(gameDir, slug.name);
      let files;
      try {
        files = await readdir(slugDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files.sort(byName)) {
        if (!file.isFile()) continue;
        const dot = file.name.lastIndexOf('.');
        if (dot <= 0) continue; // no extension (or a dotfile) -> not an image
        const ext = file.name.slice(dot + 1).toLowerCase();
        if (!IMAGE_EXTS.has(ext)) continue; // .bin and stray files are ignored
        const absPath = path.join(slugDir, file.name);
        let size;
        try {
          size = (await stat(absPath)).size;
        } catch {
          continue; // deleted between readdir and stat: gone is gone
        }
        entries.push({ game: game.name, slug: slug.name, id: file.name.slice(0, dot), ext, absPath, size });
      }
    }
  }
  return entries;
}

// Classify a listing three ways, purely and deterministically: same entries
// in, same lists out, the input array never touched.
// - targets: every non-webp image with no sibling <id>.webp -- what a run
//   would convert;
// - alreadyDone: non-webp images whose sibling <id>.webp already exists. The
//   conversion is finished; the leftover original (e.g. one fetch-pin-images
//   re-downloaded after a conversion) is deliberately never touched, which is
//   what keeps re-runs no-ops on writes and deletions;
// - webpSources: entries already .webp -- never re-encoded.
export function planConversion(entries) {
  const hasWebp = new Set(
    entries.filter((e) => e.ext === 'webp').map((e) => `${e.game}/${e.slug}/${e.id}`)
  );
  const targets = [];
  const alreadyDone = [];
  const webpSources = [];
  for (const e of entries) {
    if (e.ext === 'webp') webpSources.push(e);
    else if (hasWebp.has(`${e.game}/${e.slug}/${e.id}`)) alreadyDone.push(e);
    else targets.push(e);
  }
  return { targets, alreadyDone, webpSources };
}

// The conversion ladder for one sharp metadata() result (2026-11-06, measured
// -- see lib/icc.mjs and probes/icc-canvas-equivalence.mjs for the evidence):
// - refuse, don't handle, what no route can convert faithfully: an EXIF
//   Orientation other than 1 (browsers render the source rotated, WebP strips
//   EXIF) and a non-sRGB colour space (CMYK especially: sharp's keepIccProfile
//   path re-encodes it through bundled profiles with documented surprises).
// - strip (untagged WebP, the universal baseline every renderer agrees on)
//   when there is no profile at all, or when lib/icc.mjs recognized the
//   profile as the empirically browser-verified c2 sRGB-equivalent shape.
// - keep (keepIccProfile: the tag rides along byte-identically) for any other
//   profile -- Display-P3, unknown vendor curves, profiles we failed to parse.
//   sharp transforms no pixels on re-encode, so the browser interprets the
//   WebP exactly as it interpreted the source; we never had to prove the
//   profile, only preserve it.
// `profileRecognized` is ignored unless md.hasProfile, so callers may pass a
// single recognition verdict regardless of branch. Absent metadata fields
// read as safe exactly where sharp omits them (no orientation tag is 1, no
// profile is none); an absent space is refused: "not provably sRGB" is
// precisely the risk.
export function conversionAction(md, profileRecognized) {
  if ((md.orientation ?? 1) !== 1) {
    return { action: 'refuse', reason: `EXIF orientation ${md.orientation}` };
  }
  if (md.space !== 'srgb') {
    return { action: 'refuse', reason: `colour space ${md.space ?? '(unknown)'}` };
  }
  if (!md.hasProfile || profileRecognized) return { action: 'strip' };
  return { action: 'keep' };
}

// Should this run's counters produce or overwrite the out/.state/optimize
// record? A no-op re-run (nothing converted, re-examined, refused or failed)
// writes nothing, so the hub's storage drawer keeps showing the last real
// measurement: a fully-converted map would otherwise read savedBytes=0
// forever after one idle pass, hiding the 341,166,154 bytes the ladder
// actually saved on castlevania-belmonts-curse/streets-of-paris.
export function recordWorthWriting(counts) {
  return Boolean(counts.converted || counts.skippedBigger || counts.skippedUnsafe || counts.failed);
}

// Per-channel mean *signed* error between two interleaved byte buffers of
// `channels` channels -- the statistic the pixel round-trip verification
// gates on. Signed is the point: lossy WebP quantization noise is symmetric
// (measured |mean| <= 0.35 on real pins at quality 80) while any unwanted
// colour transform shifts whole channels systematically (tens of levels), so
// a bound of +-1 separates "encoder did its job" from "encoder did something
// to the pixels". Returns null when the buffers disagree in size.
export function channelMeanSignedError(a, b, channels = 3) {
  if (a.length !== b.length || a.length % channels !== 0) return null;
  const sums = new Array(channels).fill(0);
  for (let i = 0; i < a.length; i += channels) {
    for (let c = 0; c < channels; c++) sums[c] += b[i + c] - a[i + c];
  }
  return sums.map((s) => s / (a.length / channels));
}
