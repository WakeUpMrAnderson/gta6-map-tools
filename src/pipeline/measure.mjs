#!/usr/bin/env node
// Measure one map exhaustively and print a ready-to-paste registry entry.
//
//   node measure.mjs <page-url>
//
// Never edits lib/maps.mjs -- a human pastes the printed entry. Re-measuring a
// registered map is cross-checked against its entry and refused on drift
// (--drift-ok continues past the notice, for the one-time rect-trimming
// transition). Projection is
// used ONLY to pick the probe seed; the boundary comes from exhaustive ring
// expansion (a sampled probe once shipped a map 87% wrong). 403 is "absent"
// and is never retried; 701 is the WAF refusing non-browser clients.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { CONCURRENCY, TILES_CDN } from '../lib/config.mjs';
import { fetchPageWithRetry, fetchWithRetry, pmap, progress, sleep } from '../lib/http.mjs';
import { MAPS } from '../lib/maps.mjs';
import { touchesWorldEdge, trimVoidEdges } from '../lib/rect.mjs';
import { holePattern, rectCells, shiftRectDown } from '../lib/sweep.mjs';
import { quickSeedProbe, servedZoomRange, zoomCandidates } from '../lib/zooms.mjs';
import { extractMapData } from '../lib/scrape.mjs';
import { lngLatToTile } from '../lib/overlay.mjs';
import { expansionWithinCap, pinCandidateRect, voidCandidate, samplePoints, unionRect, pinLatLngs } from '../lib/extent.mjs';

const WAF_HINT =
  'HTTP 701: the WAF refused this client (non-browser TLS). Open the page in a real ' +
  'browser and save what you need from it, then retry later -- see knowledge/tile-pipeline.md.';
const VIEW_W = 1280, VIEW_H = 640, TILE_PX = 256;
// Z-units of margin around the pin bbox -- the ring cap's overshoot (below)
// and the pin-driven extent expansion's pad (finishRect) share it.
const PIN_PAD = 4;
// The pin-driven expansion is capped at this many tiles beyond the walked
// rect per side: legit pin reaches measured in the wild tops out around 60
// (Hyrule, 2026-11-17), while a bogus far-off site pin would balloon the
// sweep into hours of probing and a 403 refusal. Beyond the cap the
// expansion is skipped here and left to the hub's add-time auto-extension,
// which fails soft (an extend-rect refusal logs and the add completes).
const EXTENT_PIN_CAP = 160;

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const jsonOut = flag('--json');
// --drift-ok exists for exactly one transition (BACKLOG 5): rect trimming
// legitimately changes every currently-registered rect, so re-measuring a
// registered map trips the drift check below even though the measurement is
// correct. With the flag the run prints the drift notice and continues (writes
// --json, prints the entry, exit 0); humans paste afterwards. Without the flag
// the drift behavior is byte-identical to before.
const driftOk = args.includes('--drift-ok');
const pageUrl = args.find((a) => !a.startsWith('--') && a !== jsonOut);
if (!pageUrl) { console.error('usage: node measure.mjs <page-url> [--json <out.json>]'); process.exit(1); }

// ---- the page ---------------------------------------------------------------

const res = await fetchPageWithRetry(pageUrl);
if (res.status === 701) { console.error(WAF_HINT); process.exit(1); }
if (res.status !== 200) { console.error(`page returned ${res.status}`); process.exit(1); }
const md = extractMapData(await res.text());
const cfg = md.mapConfig ?? {};
const sets = cfg.tile_sets ?? [];
if (!md.map?.id || !sets.length || sets.some((s) => !s.pattern)) {
  console.error('mapData lacks map.id, mapConfig.tile_sets, or a set pattern');
  process.exit(1);
}

console.log(`map id: ${md.map.id}\nmap title: ${md.map.title}\nmap slug: ${md.map.slug}`);
for (const s of sets)
  console.log(`tile set '${s.name}': path=${s.path} pattern=${s.pattern} zoom ${s.min_zoom}..${s.max_zoom}`);

// game/slug come from the pattern's first two path segments; the page URL must agree.
const [game, slug] = sets[0].pattern.split('/');
for (const s of sets) {
  const [g, sl] = s.pattern.split('/');
  if (g !== game || sl !== slug) console.log(`WARNING: '${s.path}' does not share the ${game}/${slug} prefix`);
}
const pageHit = /mapgenie\.io\/([a-z0-9-]+)\/maps\/([a-z0-9-]+)/.exec(pageUrl.split('?')[0]);
if (!pageHit) console.log(`WARNING: not a mapgenie map page URL: ${pageUrl}`);
else if (pageHit[1] !== game || pageHit[2] !== slug)
  console.log(`WARNING: page URL says ${pageHit[1]}/${pageHit[2]}, tile pattern says ${game}/${slug}`);

// ---- tiles ------------------------------------------------------------------

// One GET per tile per run. 200 must be a real JPEG (same magic check as
// lib/tiles.mjs); 403 is absent and never retried; anything else is fatal --
// counting a weird status as absent could forge a false boundary.
const cache = new Map(); // `${path}/${z}/${x}/${y}` -> md5 | null (403)
const tileUrl = (set, z, x, y) => `${TILES_CDN}${set.pattern.replace('{z}', z).replace('{y}', y).replace('{x}', x)}`;

async function getTile(set, z, x, y) {
  const key = `${set.path}/${z}/${x}/${y}`;
  if (cache.has(key)) return cache.get(key);
  const url = tileUrl(set, z, x, y);
  // Body-read refetch: fetchWithRetry bounds connect + status, but the BODY
  // read runs here, in the caller, with no retry at all -- and a throttled
  // CDN can kill a body mid-read ("terminated", undici). Measured 2026-11-28:
  // the night-v3 interior died at 95% (25878/27239) from exactly one
  // exhausted "terminated". A terminated body cannot resume, so refetch the
  // whole request; 403 breaks early (definitive absence, never re-asked).
  let v = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3 && v === null; attempt++) {
    try {
      const r = await fetchWithRetry(url);
      if (r.status === 701) { console.error(`\n${WAF_HINT}`); process.exit(1); }
      if (r.status === 200) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error(`${url}: 200 but not a JPEG`);
        v = createHash('md5').update(buf).digest('hex');
      } else if (r.status === 403) {
        break; // absent: definitive, no refetch
      } else {
        throw new Error(`${url}: HTTP ${r.status}`);
      }
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await sleep(1000 * attempt);
    }
  }
  if (v === null && lastErr) throw lastErr;
  cache.set(key, v);
  return v;
}

// pmap + progress + loud failure: a swallowed per-tile error must never look
// like an empty ring.
async function batch(label, cells, fn) {
  let done = 0;
  const t0 = Date.now();
  // stderr cap: per-tile progress rows hit 872 KB on one run; at most one row
  // per 5% of a batch (plus its closing row) keeps a full run far under that.
  const step = Math.max(1, Math.ceil(cells.length / 20));
  const out = await pmap(cells, CONCURRENCY, async (c) => {
    const v = await fn(c);
    if (cells.length > 32) {
      done++;
      if (done % step === 0 || done === cells.length) progress(label, done, cells.length, t0);
    }
    return v;
  });
  const bad = out.find((o) => o?.__error);
  if (bad) { console.error(`\n${label}: ${bad.__error.message}`); process.exit(1); }
  return out;
}

// Complete shell at Chebyshev distance d from a box (interior excluded).
function ring(box, d) {
  const cells = [];
  for (let x = box.minX - d; x <= box.maxX + d; x++) cells.push([x, box.minY - d], [x, box.maxY + d]);
  for (let y = box.minY - d + 1; y <= box.maxY + d - 1; y++) cells.push([box.minX - d, y], [box.maxX + d, y]);
  return cells;
}

function bboxOf(cells) {
  const b = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  for (const [x, y] of cells) {
    if (x < b.minX) b.minX = x;
    if (x > b.maxX) b.maxX = x;
    if (y < b.minY) b.minY = y;
    if (y > b.maxY) b.maxY = y;
  }
  return b;
}

// ---- per tile set: seed + ring expansion + interior -------------------------

// Rings stay concentric on the seed's bounding square (a fixed reference) so
// every tile inside the final rect is probed exactly once; rings measured
// against the growing box would skip tiles. Projection appears here and
// nowhere else.
// The page's declared per-zoom extent (tile_sets[].bounds), scaled to the
// asked zoom: a tile spanning [min,max] at zoom k covers [min*2^d,
// (max+1)*2^d - 1] at zoom k+d. Null when the page declares none (some maps
// ship bounds: null -- blasphemous/cvstodia).
function declaredRectAt(set, z) {
  const bounds = set.bounds;
  if (!bounds || typeof bounds !== 'object') return null;
  const zooms = Object.keys(bounds).map(Number).filter((k) => bounds[k]?.x && bounds[k]?.y);
  if (!zooms.length) return null;
  const base = zooms.includes(z) ? z : Math.max(...zooms.filter((k) => k <= z));
  if (!Number.isFinite(base)) return null;
  const d = z - base;
  const b = bounds[String(base)];
  const scale = (v) => (d >= 0 ? v * (1 << d) : Math.floor(v / (1 << -d)));
  return { minX: scale(b.x.min), maxX: scale(b.x.max + 1) - 1, minY: scale(b.y.min), maxY: scale(b.y.max + 1) - 1 };
}

async function measureSet(set, start, pinLatLngs) {
  const seen = new Set(), hits = [];
  let topZoom = null;
  const test = async (label, cells) => {
    const fresh = cells.filter(([x, y]) => !seen.has(`${x},${y}`));
    fresh.forEach(([x, y]) => seen.add(`${x},${y}`));
    if (!fresh.length) return [];
    const recs = await batch(label, fresh, ([x, y]) => getTile(set, topZoom, x, y));
    return fresh.filter((_, i) => recs[i] !== null);
  };
  const probe = async (z, x, y) => (await getTile(set, z, x, y)) !== null;
  const seedAt = (z) => {
    const t = lngLatToTile(start.lng, start.lat, z);
    return [Math.floor(t.x), Math.floor(t.y)];
  };

  // The served zoom ladder: neither page field is trusted. Both min_zoom and
  // max_zoom are UI declarations (observed 2026-11-05: a page declaring
  // max_zoom 15 over a pyramid topping out at tiles_max_zoom 14 -- every z15
  // tile 403s while the live site fetches z14). Candidates are probed
  // hint-first (tiles_max_zoom, then the largest bounds key, then max_zoom);
  // the found top anchors the walk, the rungs below are measured one HEAD at
  // a time, and a mid-pyramid hole refuses.
  const cand = zoomCandidates(set);
  console.log(`\n== ${set.path} ==`);
  console.log(`page zooms: ${set.min_zoom}..${set.max_zoom}${Number.isFinite(set.tiles_max_zoom) ? ` (tiles_max_zoom ${set.tiles_max_zoom})` : ''} -- measuring the served ladder`);
  const probed = [];
  for (const z of cand.top) {
    const quick = await quickSeedProbe({ zoom: z, seedAt, probe });
    probed.push(`z${z}:${quick.length ? 'hit' : 'absent'}`);
    if (quick.length) { topZoom = z; break; }
  }
  if (topZoom === null) {
    // Far-off-content seeds: the quick probe cannot see content more than 3
    // rings away, so the full 32-ring spiral runs at each candidate top
    // before the run gives up. The getTile cache makes the quick probes'
    // overlap with these spirals free.
    for (const z of cand.top) {
      const seed = seedAt(z);
      console.log(`seed @z${z}: x${seed[0]} y${seed[1]} (from mapConfig.start_lng/start_lat)`);
      const seedSq = { minX: seed[0], maxX: seed[0], minY: seed[1], maxY: seed[1] };
      let found = await test(`seed probe @z${z}`, [seed]);
      for (let d = 1; !found.length && d <= 32; d++) found = await test(`seed spiral z${z} d=${d}`, ring(seedSq, d));
      probed.push(`z${z}:${found.length ? 'spiral hit' : 'absent'}`);
      if (found.length) { topZoom = z; hits.push(...found); break; }
    }
  } else {
    // Anchor the ring walk at the served top with the standard seed spiral
    // (the ladder's quick probes are already in the cache, so re-probing
    // them costs nothing and the spiral continues outward from where the
    // quick probe stopped).
    const seed = seedAt(topZoom);
    console.log(`seed @z${topZoom}: x${seed[0]} y${seed[1]} (from mapConfig.start_lng/start_lat)`);
    const seedSq = { minX: seed[0], maxX: seed[0], minY: seed[1], maxY: seed[1] };
    let found = await test('seed probe', [seed]);
    for (let d = 1; !found.length && d <= 32; d++) found = await test(`seed spiral d=${d}`, ring(seedSq, d));
    hits.push(...found);
  }
  if (topZoom === null) return { refused: `no seed found within 32 rings of any candidate zoom (${probed.join(' ')})` };
  if (!hits.length) return { refused: `the served top z${topZoom} lost its seed between probes -- the CDN retracted mid-run` };

  const range = await servedZoomRange({ top: topZoom, seedHit: hits[0], bottom: cand.bottom, probe });
  if (range.hole !== null) {
    return { refused: `zoom ${range.hole} is unserved inside the served ladder ${range.min}..${topZoom} -- the registry cannot plan a holey pyramid` };
  }
  console.log(`served zoom ladder: z${range.min}..z${topZoom} (measured rung by rung)`);

  // The page-declared bounds replace the ring walk when present (2026-11-07):
  // the site names the exact per-zoom extent, which the /games/ bucket's
  // far-beyond-content serving makes ruinous to rediscover by walking
  // (oni-refuge measured for minutes inside padded territory; some maps --
  // fully painted interiors -- have no void boundary at all). The declared
  // rect's four corners are probed as the commitment check, then the flow
  // falls through to the same interior sweep + void trim the walk feeds.
  const declared = declaredRectAt(set, topZoom);
  if (declared) {
    const corners = [
      [declared.minX, declared.minY], [declared.maxX, declared.minY],
      [declared.minX, declared.maxY], [declared.maxX, declared.maxY],
    ];
    const found = await test('declared corners', corners);
    hits.push(...found);
    console.log(`declared bounds @z${topZoom}: x${declared.minX}..${declared.maxX} y${declared.minY}..${declared.maxY} (corners served: ${found.length}/4)`);
    if (found.length < 4) {
      return { refused: `the declared bounds' corners are not fully served (${found.length}/4) -- the page's bounds disagree with the CDN at the served top; no walk fixes a wrong declaration` };
    }
    const markSeen = (pts) => { for (const [x, y] of pts) seen.add(`${x},${y}`); };

    // Trim-before-fetch (2026-11-07): the declared rect can be mostly void
    // padding (underground-laboratory: 16,384 declared tiles, 4,095 of
    // content — 75% of the interior sweep was void). Sample the rect to
    // identify the void tile (the modal md5 must dominate), walk each
    // edge's centre line inward to the first content tile, and sweep only
    // the conservative rect. Three nets keep under-planning in check: the
    // leak ring just outside expands on any served non-void tile, the
    // interior-hole refusal still fires, and VERIFY-EXTENT (pins) remains
    // the independent backstop.
    const sample = samplePoints(declared, 24);
    await batch('void sample', sample, ([x, y]) => getTile(set, topZoom, x, y));
    markSeen(sample);
    const voidMd5 = voidCandidate(sample.map(([x, y]) => cache.get(`${set.path}/${topZoom}/${x}/${y}`)));
    if (!voidMd5) {
      console.log('void sample: no dominant padding tile — sweeping the full declared rect');
      return await finishRect(set, declared, topZoom, range, seen, cache, pinLatLngs);
    }
    console.log(`void tile identified: ${voidMd5.slice(0, 8)}… — walking the edges inward`);

    // One batched round per edge; the first non-void tile walking inward
    // from the declared edge is the content boundary on that centre line.
    const walk = async (from, to, fixed, axis) => {
      const line = [];
      for (let v = from; ; v += from <= to ? 1 : -1) {
        line.push(axis === 'x' ? [v, fixed] : [fixed, v]);
        if (v === to) break;
      }
      await batch(`edge walk ${axis}=${fixed}`, line, ([x, y]) => getTile(set, topZoom, x, y));
      markSeen(line);
      for (const [x, y] of line) {
        if (cache.get(`${set.path}/${topZoom}/${x}/${y}`) !== voidMd5) return axis === 'x' ? x : y;
      }
      return to;   // all void along the line: content reaches the far end
    };
    const cy = Math.floor((declared.minY + declared.maxY) / 2);
    const cx = Math.floor((declared.minX + declared.maxX) / 2);
    const west = await walk(declared.minX, cx, cy, 'x');
    const east = await walk(declared.maxX, cx, cy, 'x');
    const north = await walk(declared.minY, cy, cx, 'y');
    const south = await walk(declared.maxY, cy, cx, 'y');
    let conservative = {
      minX: Math.max(declared.minX, west - 1),
      maxX: Math.min(declared.maxX, east + 1),
      minY: Math.max(declared.minY, north - 1),
      maxY: Math.min(declared.maxY, south + 1),
    };
    console.log(`void-aware extent: x${conservative.minX}..${conservative.maxX} y${conservative.minY}..${conservative.maxY} (declared was x${declared.minX}..${declared.maxX} y${declared.minY}..${declared.maxY})`);

    // Leak check: the ring just outside the conservative rect must be void
    // or unserved; a served non-void tile means the centre lines missed
    // content — expand and re-check (bounded rounds).
    for (let round = 1; round <= 8; round++) {
      const ringPts = [];
      for (let x = conservative.minX - 1; x <= conservative.maxX + 1; x++) {
        ringPts.push([x, conservative.minY - 1], [x, conservative.maxY + 1]);
      }
      for (let y = conservative.minY; y <= conservative.maxY; y++) {
        ringPts.push([conservative.minX - 1, y], [conservative.maxX + 1, y]);
      }
      const inDeclared = ringPts
        .filter(([x, y]) => x >= declared.minX && x <= declared.maxX && y >= declared.minY && y <= declared.maxY)
        .filter(([x, y]) => !seen.has(`${x},${y}`));
      if (!inDeclared.length) break;
      await batch(`leak ring ${round}`, inDeclared, ([x, y]) => getTile(set, topZoom, x, y));
      markSeen(inDeclared);
      const leakTiles = inDeclared.filter(([x, y]) => {
        const h = cache.get(`${set.path}/${topZoom}/${x}/${y}`);
        return h !== null && h !== voidMd5;
      });
      if (!leakTiles.length) break;
      const leakRect = bboxOf(leakTiles);
      conservative = unionRect(conservative, {
        minX: leakRect.minX - 1, maxX: leakRect.maxX + 1,
        minY: leakRect.minY - 1, maxY: leakRect.maxY + 1,
      });
      conservative.minX = Math.max(conservative.minX, declared.minX);
      conservative.minY = Math.max(conservative.minY, declared.minY);
      conservative.maxX = Math.min(conservative.maxX, declared.maxX);
      conservative.maxY = Math.min(conservative.maxY, declared.maxY);
      console.log(`leak ring ${round}: ${leakTiles.length} content tile(s) outside the conservative rect — expanded`);
    }
    return await finishRect(set, conservative, topZoom, range, seen, cache, pinLatLngs);
  }

  const box = bboxOf(hits); // the seed's bounding square, fixed from here on
  // Content bound (2026-11-07): the /games/ bucket serves tiles far beyond
  // the drawn map, so the 403 boundary the rings used to walk to may be
  // hundreds of rings away (oni-refuge measured for minutes inside padded
  // territory). The map's own pins bound the expansion: rings stop once they
  // pass the pin bbox by PAD — the void-edge trim after the interior sweep
  // keeps the rect honest either way. No pins fetched -> historical 64-ring
  // cap.
  let dCap = 64;
  if (pinLatLngs && pinLatLngs.length) {
    const pb = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    for (const l of pinLatLngs) {
      const t = lngLatToTile(l.longitude, l.latitude, topZoom);
      const x = Math.floor(t.x), y = Math.floor(t.y);
      if (x < pb.minX) pb.minX = x;
      if (x > pb.maxX) pb.maxX = x;
      if (y < pb.minY) pb.minY = y;
      if (y > pb.maxY) pb.maxY = y;
    }
    dCap = Math.max(
      box.minX - (pb.minX - PIN_PAD), (pb.maxX + PIN_PAD) - box.maxX,
      box.minY - (pb.minY - PIN_PAD), (pb.maxY + PIN_PAD) - box.maxY,
      1,
    );
    console.log(`content bound: pin bbox @z${topZoom} x${pb.minX}..${pb.maxX} y${pb.minY}..${pb.maxY} -- rings capped at d=${dCap}`);
  }
  let capped = false;
  let sawVaried = false;
  for (let d = 1; d <= dCap; d++) {
    const found = await test(`ring d=${d}`, ring(box, d));
    hits.push(...found);
    if (!found.length) break;
    if (d === dCap) { capped = true; break; }
    // Content boundary (the new-bucket rule): the void is ONE identical file
    // per map (BACKLOG 5's modal md5), and the /games/ bucket serves it for
    // hundreds of rings past the drawn map. A ring whose every tile shares
    // one md5 is padding — stop there. Trusted only AFTER a varied ring has
    // been seen, so a seed sitting in void cannot stop the walk at ring 1.
    const md5s = new Set(found.map(([x, y]) => cache.get(`${set.path}/${topZoom}/${x}/${y}`)));
    if (md5s.size > 1) sawVaried = true;
    if (sawVaried && md5s.size === 1) {
      console.log(`content boundary: ring d=${d} is uniform (${[...md5s][0]?.slice(0, 8)}…) — the interior sweep + void trim take over from here.`);
      break;
    }
  }
  const rect = bboxOf(hits);
  if (capped) console.log('WARNING: ring cap hit with hits still coming; the true extent may be larger (VERIFY-EXTENT + extend-rect.mjs cover the tail).');
  return await finishRect(set, rect, topZoom, range, seen, cache, pinLatLngs);
}

/**
 * The shared tail of both extent paths (ring walk and declared bounds):
 * fetch whatever the extent left unprobed, refuse a non-solid rectangle,
 * then trim void-padded edges back to content.
 *
 * The refusal has one measured exception (2026-11-16): the CDN's TOP rung can
 * miss whole columns/rows of tiles while the parent zoom is perfectly solid
 * (phantom-blade-zero/crimson-forest: every z15 tile of column x=16319 -- all
 * 33 rows of the rect -- 403s, while z14 over the same footprint is 578/578
 * present; a tile-generation seam, not content shape). Since the registry
 * already models the served-top-vs-page-declared-top distinction (zoomMax vs
 * pageMaxZoom, the maxNativeZoom pattern, castlevania 2026-11-05), the stable
 * fix is to CLAMP: when the parent zoom over the same footprint sweeps solid,
 * the set's top zoom drops one rung and the entry represents the map
 * faithfully at z<top. The refusal remains for holes the parent shares
 * (genuine non-rectangular content).
 */
async function finishRect(set, rect0, topZoom0, range, seen, cache, pinLatLngs) {
  let rect = rect0, topZoom = topZoom0;
  console.log(`rect @z${topZoom}: x${rect.minX}..${rect.maxX} y${rect.minY}..${rect.maxY} (${seen.size} tiles probed)`);

  // Pin-driven extent expansion (2026-11-17, the Hyrule void-band miss): the
  // centre-line boundary and the 1-ring leak check cannot see content that
  // lies beyond a void band -- Hyrule's castle interiors and border strips
  // sat 5+ tiles past the leak ring, 142 pins landed outside the rect, and
  // the add shipped ready with those regions blank. The pins are the one
  // content signal the site gives us directly, so the rect extends to the
  // pin bbox (extend-rect's exact candidate formula and pad) before the
  // interior sweep. The sweep's 403-refuse below is the same guarantee
  // extend-rect's full-edge acceptance provides: a truly absent tile inside
  // the candidate still refuses the measurement.
  if (pinLatLngs?.length) {
    const pinTiles = pinLatLngs.map((l) => {
      const t = lngLatToTile(l.longitude, l.latitude, topZoom);
      return { x: Math.floor(t.x), y: Math.floor(t.y) };
    });
    const cand = pinCandidateRect(rect, pinTiles, PIN_PAD);
    if (cand.minX < rect.minX || cand.maxX > rect.maxX || cand.minY < rect.minY || cand.maxY > rect.maxY) {
      if (expansionWithinCap(rect, cand, EXTENT_PIN_CAP)) {
        console.log(`pin-driven extent: pins reach beyond the walked boundary -- x${rect.minX}..${rect.maxX} y${rect.minY}..${rect.maxY} -> x${cand.minX}..${cand.maxX} y${cand.minY}..${cand.maxY} (${pinTiles.length} pins + pad ${PIN_PAD})`);
        rect = cand;
      } else {
        console.log(`pin-driven extent SKIPPED: the pin bbox exceeds the walked rect by more than ${EXTENT_PIN_CAP} tiles on some side -- a stray site pin would balloon the sweep; the hub's add-time auto-extension handles this case instead (it fails soft).`);
      }
    }
  }

  // Interior: fetch whatever the rings left unprobed inside the rect; then any
  // 403 in here is either content shape (refuse) or a broken top rung (clamp
  // to the solid parent -- the proof is the parent sweep below, never the
  // pattern's shape alone).
  const cells = [];
  for (let y = rect.minY; y <= rect.maxY; y++) for (let x = rect.minX; x <= rect.maxX; x++) if (!seen.has(`${x},${y}`)) cells.push([x, y]);
  await batch(`interior ${set.name}`, cells, ([x, y]) => getTile(set, topZoom, x, y));
  const holeCells = [];
  for (let y = rect.minY; y <= rect.maxY; y++) for (let x = rect.minX; x <= rect.maxX; x++) if (cache.get(`${set.path}/${topZoom}/${x}/${y}`) === null) holeCells.push({ x, y });
  const holes = holeCells.length;
  console.log(`interior holes: ${holes}`);
  if (holes > 0) {
    const pattern = holePattern(holeCells);
    console.log(`hole pattern: ${pattern.describe}`);
    const parent = topZoom - 1;
    if (parent < range.min) {
      console.log(`REFUSED: ${set.path} has ${holes} absent tiles inside its rect and z${parent} is below the served ladder's bottom (z${range.min}) -- nothing solid to clamp to.`);
      process.exit(1);
    }
    const parentRect = shiftRectDown(rect, topZoom - parent);
    console.log(`clamp check: sweeping the parent z${parent} over the same footprint (x${parentRect.minX}..${parentRect.maxX} y${parentRect.minY}..${parentRect.maxY}, ${(parentRect.maxX - parentRect.minX + 1) * (parentRect.maxY - parentRect.minY + 1)} tiles)`);
    const parentCells = rectCells(parentRect);
    await batch(`parent ${set.name}`, parentCells, ([x, y]) => getTile(set, parent, x, y));
    const parentHoles = parentCells.filter(([x, y]) => cache.get(`${set.path}/${parent}/${x}/${y}`) === null).length;
    if (parentHoles > 0) {
      console.log(`REFUSED: ${set.path} has ${holes} absent tiles inside its rect and the parent z${parent} is holed too (${parentHoles}) -- ${pattern.describe}; the content is not a solid rectangle and the registry cannot represent this map.`);
      process.exit(1);
    }
    console.log(`clamp: z${topZoom} holed (${pattern.describe}); parent z${parent} is solid over the same footprint -- clamping the set's top zoom to z${parent}. The plan loses the top rung's detail; the viewer overzooms it (maxNativeZoom pattern) and the mirror stays absent=0.`);
    rect = parentRect;
    topZoom = parent;
  }

  // BACKLOG 5: trim void-padded edges. After the interior pass every rect tile
  // has an md5 in `cache` (at the possibly-clamped top zoom), and the blank
  // tile is one identical file per map
  // (modal md5; measured on disk 2026-10-24: 2401 B hallownest, 1055 B
  // caribbean, 2419 B both onimusha maps), so the void is decidable by hash.
  // Measured registry rect vs content at zoomMax: hallownest 64x59 -> 33x21,
  // caribbean 108x128 -> 64x64, kiyomizu 121x128 -> 39x47, kyoto 64x64 -> 53x61.
  // The registry cannot carry padding the interior sweep never justified -- it
  // inflates the mirror plan and reads as a strip (caribbean ~70% void).
  const hashAt = (x, y) => cache.get(`${set.path}/${topZoom}/${x}/${y}`);
  const trim = trimVoidEdges(rect, hashAt);
  if (!trim.rect) {
    console.log(`REFUSED: ${set.path} has no content at the served top -- every tile in its rect is the void tile.`);
    process.exit(1);
  }
  const dropped = {
    left: rect.minX - trim.rect.minX, right: rect.maxX - trim.rect.maxX,
    top: rect.minY - trim.rect.minY, bottom: rect.maxY - trim.rect.maxY,
  };
  console.log(`trimmed void edges: x${rect.minX}..${rect.maxX} y${rect.minY}..${rect.maxY} -> x${trim.rect.minX}..${trim.rect.maxX} y${trim.rect.minY}..${trim.rect.maxY} (dropped left=${dropped.left} right=${dropped.right} top=${dropped.top} bottom=${dropped.bottom})`);
  return { rect: trim.rect, zoomMin: range.min, zoomMax: topZoom };
}

const start = { lng: cfg.start_lng, lat: cfg.start_lat };
if (!Number.isFinite(start.lng) || !Number.isFinite(start.lat)) {
  console.error('mapData lacks numeric mapConfig.start_lng/start_lat -- no seed is possible');
  process.exit(1);
}

// Content markers for the extent bound (see measureSet): the map's own pins,
// from the same map-data endpoint fetch-data.mjs persists. Best effort -- a
// failure degrades to the historical 64-ring cap, never a refusal. One retry
// on a 200-empty answer: the API transiently returned 0 locations for
// crimson-forest (map 1066) during a hub add while the same call answered
// 320 minutes later (measured 2026-11-16) -- a silent empty would quietly
// disable the pin content bound for the whole run.
const pinsFromApi = async (url) => {
  const r = await fetchWithRetry(url);
  if (r.status !== 200) return { status: r.status, pins: null };
  const data = await r.json();
  return { status: 200, pins: pinLatLngs(data.locations) };
};
let apiPins = null;
try {
  const url = `https://mapgenie.io/api/v1/maps/${md.map.id}/data`;
  let { status, pins } = await pinsFromApi(url);
  if (status === 200 && pins.length === 0) {
    await new Promise((res) => setTimeout(res, 1500));
    ({ status, pins } = await pinsFromApi(url));
  }
  if (pins) {
    apiPins = pins;
    console.log(`content markers: ${pins.length} pins fetched from the map-data API`);
  } else {
    console.log(`map-data API answered ${status} -- rings fall back to the 64 cap`);
  }
} catch (e) {
  console.log(`map-data fetch failed (${e.message}) -- rings fall back to the 64 cap`);
}

const rects = [];
const measured = [];
for (const set of sets) {
  const r = await measureSet(set, start, apiPins);
  if (r.refused) { console.log(`${set.path}: ${r.refused}`); process.exit(1); }
  measured.push(r);
  rects.push(r.rect);
}

// ---- union ------------------------------------------------------------------

// Zooms are MEASURED per set now (the served ladder), not read from the page.
// The mirror demands absent(403)=0 across the whole plan, and each set's
// served pyramid tops out where it tops out -- so the registry's one zoom
// range is the INTERSECTION of the per-set measured ranges, the same rule as
// the rect below. A declared range is never planned again.
const zoomMin = Math.max(...measured.map((m) => m.zoomMin));
const zoomMax = Math.min(...measured.map((m) => m.zoomMax));
if (zoomMin > zoomMax) {
  console.log(`REFUSED: sets' served zoom ranges are disjoint (${measured.map((m, i) => `${sets[i].name}: z${m.zoomMin}..${m.zoomMax}`).join(', ')}) -- the registry carries one range for every set.`);
  process.exit(1);
}
if (new Set(measured.map((m) => m.zoomMax)).size > 1 || new Set(measured.map((m) => m.zoomMin)).size > 1)
  console.log(`WARNING: tile sets' served ranges differ (${measured.map((m, i) => `${sets[i].name}: z${m.zoomMin}..${m.zoomMax}`).join(', ')}) -- the common range z${zoomMin}..${zoomMax} is the intersection.`);
// The registry carries ONE rect for every set, and the mirror demands
// absent(403)=0 across the whole plan (knowledge/tile-pipeline.md) -- so the
// rect is the INTERSECTION of the per-set extents. A union would widen the
// plan into space some set 403s (observed: clean-v1's void margin extended
// past titles-v1's and the union shipped rows titles-v1 never covered).
const union = {
  minX: Math.max(...rects.map((r) => r.minX)),
  maxX: Math.min(...rects.map((r) => r.maxX)),
  minY: Math.max(...rects.map((r) => r.minY)),
  maxY: Math.min(...rects.map((r) => r.maxY)),
};
if (union.minX > union.maxX || union.minY > union.maxY) {
  console.log(`REFUSED: per-set rects are disjoint -- one rect cannot serve every set.`);
  process.exit(1);
}
// BACKLOG 5: a rect touching the world edge means ring expansion never found a
// 403 boundary -- the grid ended first, so the walk may have carried void all
// the way to the corner (observed: caribbean-sea registered maxX=maxY=16383,
// the last tile of the z14 world, on a rect that is ~70% void). Per-set
// trimming above cannot be trusted on such a rect, because "the void stops"
// there only proves the grid ended. Refuse; the map needs a human look, not a
// paste.
if (touchesWorldEdge(union, zoomMax)) {
  console.log(`REFUSED: the common rect x${union.minX}..${union.maxX} y${union.minY}..${union.maxY} touches the world edge at z${zoomMax} -- ring expansion had no 403 boundary and may have void-walked to the corner.`);
  process.exit(1);
}
console.log(`\ncommon rect @z${zoomMax}: x${union.minX}..${union.maxX} y${union.minY}..${union.maxY} (covers ${sets.map((s) => s.name).join(', ')})`);
const differs = (r, u) => r.minX !== u.minX || r.maxX !== u.maxX || r.minY !== u.minY || r.maxY !== u.maxY;
const differing = sets.filter((s, i) => differs(rects[i], union));
if (differing.length) console.log(`WARNING: rects differ for: ${differing.map((s) => s.path).join(', ')}`);

// ---- content census (first tile set decides zUsable) ------------------------

console.log(`\ncontent census on '${sets[0].name}':`);
const rounds = [];
for (let z = zoomMin; z <= zoomMax; z++) {
  const sh = zoomMax - z;
  const r0 = { minX: union.minX >> sh, maxX: union.maxX >> sh, minY: union.minY >> sh, maxY: union.maxY >> sh };
  const total = (r0.maxX - r0.minX + 1) * (r0.maxY - r0.minY + 1);
  if (total > 4096) { console.log(`  z${z}: skipped census (too many tiles)`); continue; }
  const cells = [];
  for (let y = r0.minY; y <= r0.maxY; y++) for (let x = r0.minX; x <= r0.maxX; x++) cells.push([x, y]);
  const recs = await batch(`census z${z}`, cells, ([x, y]) => getTile(sets[0], z, x, y));
  const counts = new Map();
  for (const h of recs) if (h !== null) counts.set(h, (counts.get(h) ?? 0) + 1);
  let modal = null, modalN = 0;
  for (const [h, n] of counts) if (n > modalN) { modal = h; modalN = n; }
  if (modalN < 2) modal = null; // a hash seen once is not evidence of void padding
  const present = recs.filter((h) => h !== null).length;
  const content = cells.filter((_, i) => recs[i] !== null && recs[i] !== modal);
  let box = null;
  if (!present) console.log(`  z${z}: 0/${total} tiles, 0 non-blank, content bbox none`);
  else if (!content.length) console.log(`  z${z}: ${present}/${total} tiles, 0 non-blank, content bbox none (every tile one hash -- no content)`);
  else {
    box = bboxOf(content);
    const w = (box.maxX - box.minX + 1) * TILE_PX, h = (box.maxY - box.minY + 1) * TILE_PX;
    console.log(`  z${z}: ${present}/${total} tiles, ${content.length} non-blank, content bbox x${box.minX}..${box.maxX} y${box.minY}..${box.maxY} (~${w}x${h} px)`);
  }
  rounds.push({ z, box });
}

const fits = (b) => (b.maxX - b.minX + 1) * TILE_PX >= VIEW_W && (b.maxY - b.minY + 1) * TILE_PX >= VIEW_H;
const fit = rounds.find((r) => r.box && fits(r.box));
if (!fit) console.log(`no censused zoom fills a ${VIEW_W}x${VIEW_H} viewport; falling back to zoomMin`);
const zUsable = fit ? fit.z : zoomMin;
console.log(`\nzUsable: ${zUsable}`);

// Re-measuring a registered map must agree with its entry; drift means either
// the site moved or this measurement is wrong -- either way a pasteable entry
// with exit 0 would launder it (observed: a union rect wider than the registry
// printed cleanly). Refuse instead.
const known = MAPS[`${game}/${slug}`];
if (known) {
  const sameRect = ['minX', 'maxX', 'minY', 'maxY'].every((k) => known.rect[k] === union[k]);
  if (!sameRect || known.zUsable !== zUsable) {
    console.log('UPSTREAM DRIFT: registry facts no longer match the live 403 boundary');
    console.log(`registry: x${known.rect.minX}..${known.rect.maxX} y${known.rect.minY}..${known.rect.maxY} (zUsable ${known.zUsable})`);
    console.log(`live measured (intersection): x${union.minX}..${union.maxX} y${union.minY}..${union.maxY} (zUsable ${zUsable})`);
    console.log('The registry rect is the largest stably solid rectangle across all sets; do not paste over it on one run\'s say-so.');
    if (driftOk) {
      console.log('--drift-ok given: continuing past the drift. Expected for the BACKLOG 5 rect-trimming transition -- every registered rect changes when void edges are trimmed; humans paste the printed entry afterwards.');
    } else {
      process.exit(1);
    }
  } else {
    console.log(`matches registry entry '${game}/${slug}' (rect and zUsable unchanged).`);
  }
}

// ---- ready-to-paste registry entry -----------------------------------------

const q = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const setName = (pattern) => {
  const parts = pattern.split('/');
  const i = parts.findIndex((p) => p.includes('{'));
  if (i < 2) throw new Error(`cannot find the set-name segment in pattern '${pattern}'`);
  return parts[i - 1];
};
// The URL segment order, from the page's own template: most maps key
// {z}/{y}/{x}, some (observed: caribbean-sea) key {z}/{x}/{y}. A mirror built
// with the wrong order is the whole map transposed -- the registry carries
// `axis` for exactly this. 'yx' stays the implicit default when absent.
const setAxis = (pattern) => (pattern.indexOf('{x}') < pattern.indexOf('{y}') ? 'xy' : 'yx');
const axes = [...new Set(sets.map((s) => setAxis(s.pattern)))];
if (axes.length > 1) console.log(`WARNING: tile sets disagree on segment order (${axes.join(' vs ')}); the registry model carries ONE axis -- this map needs a human.`);
const axis = axes[0];
const entry = {
  id: md.map.id,
  game,
  slug,
  title: md.map.title ?? slug,
  pageUrl,
  tilePath: `${game}/${slug}`,
  tileSets: sets.map((s) => setName(s.pattern)),
  axis,
  zoomMin,
  zoomMax,
  // The page's own declared top (max_zoom), which may exceed the served top
  // -- castlevania declared 15 while the CDN 403s every z15 tile (measured
  // 2026-11-05, src/lib/zooms.mjs). The viewer spends it on the
  // maxNativeZoom pattern: UI zoom continues above the served pyramid while
  // the tile LOD clamps at zoomMax.
  pageMaxZoom: Math.max(...sets.map((s) => s.max_zoom ?? zoomMax)),
  zUsable,
  rect: { minX: union.minX, maxX: union.maxX, minY: union.minY, maxY: union.maxY },
};
if (jsonOut) {
  await writeFile(jsonOut, JSON.stringify(entry, null, 2));
  console.log(`\nwrote registry entry: ${jsonOut}`);
}
console.log('\nregistry entry (paste into MAPS in lib/maps.mjs):');
console.log(`  ${q(`${game}/${slug}`)}: {`);
console.log(`    id: ${md.map.id},`);
console.log(`    game: ${q(game)},`);
console.log(`    slug: ${q(slug)},`);
console.log(`    title: ${q(md.map.title ?? slug)},`);
console.log(`    pageUrl: ${q(pageUrl)},`);
console.log(`    tilePath: ${q(`${game}/${slug}`)},`);
console.log(`    tileSets: [${sets.map((s) => q(setName(s.pattern))).join(', ')}],`);
if (axis !== 'yx') console.log(`    axis: ${q(axis)}, // {x} before {y} in the site's template`);
console.log(`    zoomMin: ${zoomMin},`);
console.log(`    zoomMax: ${zoomMax},`);
console.log(`    zUsable: ${zUsable},`);
console.log(`    rect: { minX: ${union.minX}, maxX: ${union.maxX}, minY: ${union.minY}, maxY: ${union.maxY} },`);
console.log('  },');
console.log(`\nexpected tiles: ${(union.maxX - union.minX + 1) * (union.maxY - union.minY + 1)} per set`);
