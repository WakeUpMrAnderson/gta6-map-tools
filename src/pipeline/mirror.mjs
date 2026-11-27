#!/usr/bin/env node
// Mirror registered maps' tile pyramids. Personal offline archive.
//
//   node mirror.mjs                            # every registered map (resumable)
//   node mirror.mjs hollow-knight/hallownest   # one map
//   node mirror.mjs --verify [key...]          # check disk against the plan, no network
//
// A --verify run ends each map with one machine-readable line,
// `VERIFY-SUMMARY expected=<n> present=<n> missing=<n> sizeMismatch=<n>`,
// which the hub's verify job (BACKLOG 2c) parses into the per-map record it
// serves on GET /api/verify. Exits non-zero if verification fails, so it can
// never silently "succeed" with a partial mirror.
import { mkdir, readFile } from 'node:fs/promises';
import { outPath } from '../lib/paths.mjs';
import { logWarn } from '../lib/errors.mjs';
import { buildPlan, downloadPlan, verifyDisk } from '../lib/tiles.mjs';
import { allMaps, getMap, manifestPath, dataDir } from '../lib/maps.mjs';
import { lngLatToTile } from '../lib/overlay.mjs';
import { fetchWithRetry } from '../lib/http.mjs';
import { writeFileAtomic } from '../lib/atomic.mjs';

const OUT = outPath('tiles');
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const verifyOnly = process.argv.includes('--verify');
const maps = args.length ? args.map((a) => getMap(a)) : allMaps();

let anyMissing = false;
for (const map of maps) {
  const ok = await mirrorOne(map);
  if (!ok) anyMissing = true;
}
process.exitCode = anyMissing ? 1 : 0;

// The previous manifest's sizes are the resume-run's size cross-check: without
// them verifyDisk can only ask "is it a complete JPEG", not "is it the file we
// recorded". A manifest without sizes (pre-BACKLOG-3, or a first run) is not
// an error: no size info means no size checks, and this run records them.
async function previousSizes(mp) {
  try {
    const prev = JSON.parse(await readFile(mp, 'utf8'));
    if (prev.sizes && typeof prev.sizes === 'object') return prev.sizes;
    console.log('manifest has no recorded sizes: no size cross-check this run; this run records them.');
  } catch {
    console.log('no readable previous manifest: no size cross-check this run; this run records them.');
  }
  return null;
}

async function mirrorOne(map) {
  const plan = buildPlan(map);
  const mp = manifestPath(map);
  const prevSizes = await previousSizes(mp);
  console.log(`\n=== ${map.key} (map ${map.id}) ===`);
  console.log(`plan: ${plan.length} tiles (${map.tileSets.length} layers, z${map.zoomMin}-${map.zoomMax})`);
  console.log(`rect @z${map.zoomMax}: x${map.rect.minX}..${map.rect.maxX} y${map.rect.minY}..${map.rect.maxY}`);

  if (!verifyOnly) {
    const r = await downloadPlan(OUT, plan, { sizes: prevSizes });
    // re-verified = tiles the resume gate accepted as whole; refetched = tiles
    // it rejected (missing, truncated, zero-byte, wrong size) and downloaded
    // again. In those words, because "skipped" alone hides what was checked.
    console.log(`\ndownload: saved=${r.saved} skipped=${r.skipped} (re-verified=${r.skipped} refetched=${r.saved}) absent(403)=${r.absent} failed=${r.failed.length} in ${(r.ms / 1000).toFixed(0)}s`);
    console.log(`bytes: ${(r.bytes / 1048576).toFixed(1)} MB`);
    if (r.failed.length) {
      console.log('\nfailures (first 10):');
      for (const f of r.failed.slice(0, 10)) console.log('  ' + f);
    }
  }

  const v = await verifyDisk(OUT, plan, { sizes: prevSizes });
  const pct = ((v.present / v.expected) * 100).toFixed(1);
  console.log(`\nverify: ${v.present}/${v.expected} tiles present (${pct}%)`);
  if (v.corruptCount) {
    console.log(`CORRUPT ${v.corruptCount} tiles (present but not a complete JPEG), e.g.:`);
    for (const c of v.corrupt) console.log('  ' + c);
  }
  if (v.sizeMismatchCount) {
    console.log(`SIZE MISMATCH ${v.sizeMismatchCount} tiles (complete JPEG, wrong byte count vs manifest), e.g.:`);
    for (const c of v.sizeMismatch) console.log('  ' + c);
  }
  console.log(`on disk: ${(v.bytes / 1048576).toFixed(1)} MB`);

  // Write a manifest so a later run (or a diff) can see exactly what is missing.
  // `sizes` records every present-and-whole tile's byte count, so the next run's
  // resume gate can reject a complete-but-wrong file. Merged over the previous
  // manifest's sizes: a size-mismatch tile whose refetch then fails keeps its
  // recorded size, so the next run re-flags it instead of silently accepting a
  // wrong-but-complete JPEG. Stale entries for deleted tiles are harmless --
  // sizes are only consulted when the file exists. Written atomically: a
  // run killed mid-manifest must not leave truncated JSON at the real path.
  await mkdir(mp.slice(0, mp.lastIndexOf('/')), { recursive: true });
  await writeFileAtomic(
    mp,
    JSON.stringify({ generated: new Date().toISOString(), page: map.pageUrl, mapId: map.id, rect: map.rect, tileSets: map.tileSets, expected: v.expected, present: v.present, missing: v.missing, corrupt: v.corrupt, sizes: { ...(prevSizes ?? {}), ...v.sizes } }, null, 2)
  );

  // Machine-readable final line (BACKLOG 2c): the hub's verify job parses this
  // one line into the per-map record it writes under out/.state/verify/. The
  // record's `missing` counts everything a resumable download would refetch
  // for being absent OR corrupt -- a corrupt tile is a missing good tile, and
  // folding it here keeps expected = present + missing + sizeMismatch, so the
  // record's `ok` is computable from the line alone. sizeMismatch keeps its
  // own counter, matching verifyDisk's separate operator-response category.
  const summary = `VERIFY-SUMMARY expected=${v.expected} present=${v.present} missing=${v.missingCount + v.corruptCount} sizeMismatch=${v.sizeMismatchCount}`;
  if (v.missingCount > 0 || v.corruptCount > 0 || v.sizeMismatchCount > 0) {
    if (v.missingCount > 0) {
      console.log(`\nMISSING ${v.missingCount} tiles, e.g.:`);
      for (const m of v.missing) console.log('  ' + m);
    }
    console.log('\nre-run `node mirror.mjs` to fill the gaps (it is resumable).');
    console.log(summary);
    return false;
  }
  console.log('OK: mirror complete.');

  // BACKLOG 11: pins beyond the mirror extent are invisible to this verify
  // (the manifest rect bounds it), so an under-measured map announces
  // itself here — the fix is extend-rect.mjs + a resumable delta. Pins not
  // fetched yet (a measure-before-data map) simply skip the check.
  try {
    const pins = JSON.parse(await readFile(dataDir(map) + '/pins.json', 'utf8'));
    const r = map.rect;
    let outside = 0;
    for (const p of pins) {
      if (!Number.isFinite(p.lng) || !Number.isFinite(p.lat)) continue;
      const t = lngLatToTile(p.lng, p.lat, map.zoomMax);
      const x = Math.floor(t.x), y = Math.floor(t.y);
      if (x < r.minX || x > r.maxX || y < r.minY || y > r.maxY) outside++;
    }
    console.log(`VERIFY-EXTENT pinsOutside=${outside} total=${pins.length}`);
    if (pins.length === 0) {
      // Durable warning: with 0 pins the extent check is vacuous -- it cannot
      // flag an under-measured rect (the Hyrule void-band miss shipped this
      // way, 2026-11-17).
      await logWarn('extent', 'extent verification vacuous: 0 pins in pins.json', { key: `${map.game}/${map.slug}` });
    }
  } catch { /* no pins.json yet */ }

  // Sanity: make sure the site is still telling us the same thing we hardcoded.
  if (!verifyOnly) {
    try {
      const r = await fetchWithRetry(map.pageUrl);
      const html = await r.text();
      const ok = html.includes(map.slug);
      console.log(`\nsite check: page ${r.status}, mentions '${map.slug}': ${ok}`);
      if (!ok) console.log('WARNING: the live page no longer looks like the one we mirrored.');
    } catch (e) {
      console.log(`\nsite check failed (non-fatal): ${e.message}`);
    }
  }

  console.log(summary);
  return true;
}
