#!/usr/bin/env node
// Fetch and store one map's legend + pin data from the public API and the page.
//
// The tiles give you the map image; this gives it meaning. The API returns the
// legend regions (root ones: "Ancient Basin", "City of Tears", ...) as GeoJSON
// polygons plus location pins with titles/descriptions; the page's
// window.mapData carries the groups/categories tree the API omits.
//
//   node fetch-data.mjs [map-key]     # default: lib/maps.mjs DEFAULT_MAP
//   node fetch-data.mjs --page <saved.html> --api <saved.json> [map-key]
//
// The main site's WAF blocks non-browser TLS fingerprints (HTTP 701 for Node
// AND curl, observed 2026-10; the tile/media CDNs are unaffected). If the
// direct fetch is refused, open the two URLs in a real browser, save them, and
// pass the files: the page as "Webpage, HTML only" and the API response as .json.
//   page: <map.pageUrl>
//   api:  https://mapgenie.io/api/v1/maps/<id>/data
//
// Coordinates in this API are NOT normalised 0..1 despite appearances -- they
// are literal longitude/latitude degrees. Verified against the live MapLibre
// instance: map.getCenter() returns exactly mapConfig.start_lat/start_lng, and
// region vertices convert to tiles that fall inside our mirrored extent.
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dataDir, getMap } from '../lib/maps.mjs';
import { fetchPageWithRetry, fetchWithRetry } from '../lib/http.mjs';
import { embeddedFramesToContract, extractIconManifestUrl, extractMapData, extractMarkerBase } from '../lib/scrape.mjs';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { logWarn } from '../lib/errors.mjs';

const argv = process.argv.slice(2);
const fileArg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const pageFile = fileArg('--page');
const apiFile = fileArg('--api');
const map = getMap(argv.find((a) => !a.startsWith('--') && a !== pageFile && a !== apiFile));
const OUT = dataDir(map);
await mkdir(OUT, { recursive: true });

const API_URL = `https://mapgenie.io/api/v1/maps/${map.id}/data`;
let data;
if (apiFile) {
  data = JSON.parse(await readFile(apiFile, 'utf8'));
} else {
  const r = await fetchPageWithRetry(API_URL);
  if (r.status === 701) {
    console.error(`API refused with 701 (WAF blocks non-browser TLS). Open ${API_URL} in a real browser, save the JSON, and re-run with --api <file>.`);
    process.exit(1);
  }
  if (r.status !== 200) {
    console.error(`API returned ${r.status}`);
    process.exit(1);
  }
  data = await r.json();
}
// All writes below go through writeFileAtomic (BACKLOG 3): the API and page
// fetches are the slow, fragile part (WAF 701, browser-saved fallback files),
// so a run killed during a save must not leave half a JSON payload at the real
// path -- there is no cheaper way to reproduce it than the whole fetch again.
await writeFileAtomic(`${OUT}/map-data.json`, JSON.stringify(data));
console.log(`saved map-data.json (${JSON.stringify(data).length} bytes)`);

// The legend: root regions only (those without a parent).
const regions = data.regions ?? [];
const roots = regions.filter((r) => !r.parent_region_id).map((r) => ({
  id: r.id,
  title: r.title,
  subtitle: r.subtitle,
  polygon: r.features?.[0]?.geometry?.coordinates ?? null,
}));
await writeFileAtomic(`${OUT}/regions.json`, JSON.stringify(roots, null, 1));
console.log(`saved regions.json: ${roots.length} legend regions`);
for (const r of roots) console.log(`  - ${r.title}`);

// Pins, trimmed to what an offline viewer needs.
const pins = (data.locations ?? []).map((l) => ({
  id: l.id,
  title: l.title,
  desc: l.description,
  lat: parseFloat(l.latitude),
  lng: parseFloat(l.longitude),
  region: l.region_id,
  cat: l.category_id,
  img: (l.media ?? [])[0]?.url ?? null,
}));
await writeFileAtomic(`${OUT}/pins.json`, JSON.stringify(pins));
console.log(`saved pins.json: ${pins.length} pins (${pins.filter((p) => p.desc).length} with descriptions)`);
if (pins.length === 0) {
  // Durable warning (the Diagnostics file): 0 pins makes VERIFY-EXTENT
  // vacuous -- it can no longer flag under-measured extents. The measured
  // 0-pins transient (crimson-forest, 2026-11-16) and genuine upstream data
  // holes (kh3) both land here.
  await logWarn('pins', 'map-data API returned 0 locations -- extent verification is vacuous for this run', { key: `${map.game}/${map.slug}` });
}

// The page blob: layer names, groups/categories with sprite icon names.
// Without this the viewer cannot build a category sidebar or label layers.
// Fetched once here and reused: the marker sprite path lives in this same
// page, and the marker assets are per game, not per map.
let page = null;
let pageHtml = null;
try {
  if (pageFile) {
    pageHtml = await readFile(pageFile, 'utf8');
    page = extractMapData(pageHtml);
  } else {
    const rr = await fetchPageWithRetry(map.pageUrl);
    if (rr.status !== 200) throw new Error(`page returned ${rr.status}`);
    pageHtml = await rr.text();
    page = extractMapData(pageHtml);
  }
  await writeFileAtomic(`${OUT}/page-map-data.json`, JSON.stringify(page));
  const cats = (page.groups ?? []).reduce((a, g) => a + (g.categories ?? []).length, 0);
  console.log(`saved page-map-data.json: ${page.groups?.length ?? 0} groups / ${cats} categories`);
  if (page.map && page.map.id !== map.id) {
    console.log(`WARNING: page says map id ${page.map.id}, registry says ${map.id}`);
  }
} catch (e) {
  console.log(`page-map-data.json skipped: ${e.message}`);
}

// Marker sprite: the site's own pin icons, one sheet per game.
//
// The path is per game and carries a version segment that changes with the
// game's asset release (onimusha: /markers/v38/, hollow-knight: /markers/).
// Constructing it gets an S3 403 -- a missing key, not a block -- so take the
// real path from the page we just fetched.
//
// The @2x sheet is what the page itself uses; the 1x sheet has the same frame
// map at half size, so the pair must be the same scale or the frames land on
// the wrong pixels.
const markerBase = pageHtml ? extractMarkerBase(pageHtml) : null;
if (!markerBase) {
  console.log('markers skipped: no marker sprite URL in the page');
  // Durable warning: without the sheet the viewer draws every pin as a dot
  // (measured 2026-11-17 -- the site moved the sprite to a same-origin
  // marker_sprite_url page field and the old URL vanished).
  await logWarn('markers', 'markers skipped: no marker sprite URL in the page — pins render as dots', { key: `${map.game}/${map.slug}` });
} else {
  // The 1x pair: the viewer draws each frame at its raw size, so a @2x sheet
  // would double every pin. The frame map and the sheet must also be the same
  // scale, or frames land on the wrong pixels.
  let saved = 0;
  for (const [f, outName] of [['markers.json', 'markers.json'], ['markers.png', 'markers.png']]) {
    try {
      const rr = await fetchWithRetry(`${markerBase}/${f}`);
      if (rr.status === 200) {
        const buf = Buffer.from(await rr.arrayBuffer());
        await writeFileAtomic(`${OUT}/${outName}`, buf);
        console.log(`saved ${outName} (${buf.length} bytes)`);
        saved++;
      } else {
        console.log(`markers/${f} skipped: HTTP ${rr.status}`);
      }
    } catch (e) {
      console.log(`markers/${f} skipped: ${e.message}`);
    }
  }
  if (saved < 2) {
    // Tier 2 (BACKLOG 14, executed 2026-11-17): the site's new icon-set
    // system -- the page's icon_manifest_url declares an atlas + the
    // m.<slug>.<hash> marker frames (@2x). Build the 1x pair: downscale the
    // atlas 50% (sharp -- the sanctioned dependency) and halve the frame
    // coords (embeddedFramesToContract). The legacy pair above stays tier 1;
    // this fires only when it came up short.
    let sharp = null;
    try { sharp = (await import('sharp')).default; } catch { /* fresh clone: no node_modules */ }
    try {
      const manifestUrl = extractIconManifestUrl(pageHtml ?? '');
      if (!sharp) throw new Error('sharp is not installed (bare `npm install` restores it)');
      if (!manifestUrl) throw new Error('the page carries no icon_manifest_url');
      const manifest = JSON.parse(Buffer.from(await (await fetchWithRetry(manifestUrl)).arrayBuffer()).toString('utf8'));
      const frames = embeddedFramesToContract(manifest.markers);
      if (!Object.keys(frames).length) throw new Error('the manifest declares no usable marker frames');
      const atlasBuf = Buffer.from(await (await fetchWithRetry(manifest.atlas.url)).arrayBuffer());
      const meta = await sharp(atlasBuf).metadata();
      const sheet = await sharp(atlasBuf).resize(Math.round(meta.width / 2)).png().toBuffer();
      await writeFileAtomic(`${OUT}/markers.png`, sheet);
      await writeFileAtomic(`${OUT}/markers.json`, JSON.stringify(frames));
      console.log(`saved markers pair from the icon-set manifest (${Object.keys(frames).length} frames, sheet ${Math.round(meta.width / 2)}x${Math.round(meta.height / 2)})`);
      saved = 2;
    } catch (e) {
      console.log(`icon-set fallback skipped: ${e.message}`);
    }
  }
  if (saved < 2) {
    await logWarn('markers', `marker sprite incomplete: ${saved}/2 files saved — pins render as dots until a re-fetch`, { key: `${map.game}/${map.slug}` });
  }
}
