#!/usr/bin/env node
// Fetch a game's written guide pages (the site's "Guides" list -- one article
// per category: "All Banks in GTA 6", "All Kitty Litter Labs", ...) and parse
// each one's location table into structured data.
//
//   node src/pipeline/fetch-guides.mjs <game> [--refetch]
//
// Writes data/<game>/guides.json: one entry per guide
//   { slug, url, title, intro, rows: [{ title, regionId, region, locationId,
//       info: [{ label, values }] }] }
//
// The KEY property of these pages: every table row links its location as
// `?locationIds=<pin id>` -- so a guide row binds to the EXACT map pin, and
// the viewer's guides browser can fly to it (a navigation the upstream site
// itself only offers as a full page reload).
//
// The info cells arrive as mapgenie's HTML fragments (<p><strong>Label:</strong>
// </p><ul><li>...). They are RESTRUCTURED at scrape time into [{label, values}]
// so the viewer never renders upstream markup -- the guides browser presents
// the same facts in its own design language.
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fetchPageWithRetry } from '../lib/http.mjs';
import { dataDir } from '../lib/maps.mjs';
import { outPath } from '../lib/paths.mjs';
import { logWarn } from '../lib/errors.mjs';
import { parseGuidePage, parseGuideLinks } from '../lib/guides-parser.mjs';
import { diffGuides } from '../lib/guide-utils.mjs';

const game = process.argv[2];
if (!game || game.includes('/') || game.startsWith('--')) {
  console.error('usage: node src/pipeline/fetch-guides.mjs <game>');
  process.exit(1);
}
const refetch = process.argv.includes('--refetch') || process.argv.includes('--diff');

const OUT = path.join(dataDir({ game, slug: '' }), 'guides.json');

// ---- 1. enumerate the game's guide slugs from the game page -----------------

const page = await fetchPageWithRetry(`https://mapgenie.io/${game}`);
if (page.status !== 200) {
  console.error(`game page returned ${page.status} -- cannot enumerate guides`);
  process.exit(1);
}
const slugs = parseGuideLinks(await page.text(), game);
if (slugs.length === 0) {
  console.log(`no guide links found on https://mapgenie.io/${game} -- nothing to fetch`);
  await writeFile(OUT, JSON.stringify({ game, guides: [], generatedAt: emptyStamp() }, null, 1));
  process.exit(0);
}
console.log(`guides: ${slugs.length} pages enumerated from the game page`);

// ---- 2. fetch + parse each guide page ----------------------------------------

const existing = await readFile(OUT, 'utf8').then(JSON.parse).catch(() => null);
const prior = new Map((existing?.guides ?? []).map((g) => [g.slug, g]));
const guides = [];
let failed = 0;

for (const slug of slugs) {
  const url = `https://mapgenie.io/${game}/guides/${slug}`;
  const cached = prior.get(slug);
  if (cached && !refetch) {
    guides.push(cached);
    continue;
  }
  try {
    const r = await fetchPageWithRetry(url);
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const html = await r.text();
    const parsed = parseGuidePage(html, { game, slug });
    guides.push(parsed);
    console.log(`  ${slug}: ${parsed.rows.length} locations`);
    await sleep(1200); // paced: 24 pages against the main site, no burst
  } catch (e) {
    failed += 1;
    console.error(`  ${slug}: FAILED (${e.message})`);
    await logWarn('guides', `guide page failed: ${slug} -- ${e.message}`, { key: game });
    if (cached) guides.push(cached); // stale entry beats a hole: note it
  }
}

// ---- 3. persist ----------------------------------------------------------------

// --diff: the whole point of a refresh is knowing WHAT changed upstream. The
// comparison is locationId-keyed (stable site pin ids) via diffGuides; the
// fresh capture still writes over guides.json either way.
if (process.argv.includes('--diff') && existing) {
  const d = diffGuides(existing.guides, guides);
  console.log(`diff vs previous capture: +${d.added.length} added, -${d.removed.length} removed, ~${d.changed.length} renamed`);
  for (const r of d.added.slice(0, 20)) console.log(`  + ${r.slug}: ${r.title}`);
  for (const r of d.removed.slice(0, 20)) console.log(`  - ${r.slug}: ${r.title}`);
  for (const r of d.changed.slice(0, 20)) console.log(`  ~ ${r.slug}: ${r.title}`);
}

// Consistency: a guide row's locationId must exist in one of the game maps'
// pins.json files (the fly-to contract). A mismatch means the site renumbered
// pins or the map data is stale -- say so loudly rather than shipping dead
// "Show on map" buttons. Guides are game-level; pins are map-level, so every
// map dir of the game contributes ids.
try {
  const gameDir = dataDir({ game, slug: '' });
  const pinIds = new Set();
  for (const ent of await readdir(gameDir, { withFileTypes: true }).catch(() => [])) {
    if (!ent.isDirectory()) continue;
    try {
      const pins = JSON.parse(await readFile(path.join(gameDir, ent.name, 'pins.json'), 'utf8'));
      for (const p of pins) if (Number.isFinite(p.id)) pinIds.add(p.id);
    } catch { /* a map dir without pins.json contributes nothing */ }
  }
  if (pinIds.size > 0) {
    let orphan = 0;
    for (const g of guides) for (const r of g.rows) {
      if (r.locationId != null && !pinIds.has(r.locationId)) orphan += 1;
    }
    if (orphan > 0) {
      console.warn(`WARNING: ${orphan} guide rows reference pins missing from the maps' pins.json -- their Show-on-map buttons will be disabled`);
      await logWarn('guides', `${orphan} guide rows reference pins missing from pins.json`, { key: game });
    }
  }
} catch { /* no map data yet (fetch-data not run) -- nothing to check */ }

const payload = {
  game,
  generatedAt: new Date().toISOString(),
  guides,
};
await mkdir(path.dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(payload), { encoding: 'utf8' });
console.log(`written: ${OUT} (${guides.length} guides, ${failed} failed)`);
process.exitCode = failed > 0 ? 1 : 0;

function emptyStamp() {
  return new Date().toISOString();
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
