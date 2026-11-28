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
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fetchPageWithRetry } from '../lib/http.mjs';
import { dataDir } from '../lib/maps.mjs';
import { outPath } from '../lib/paths.mjs';
import { logWarn } from '../lib/errors.mjs';
import { parseGuidePage, parseGuideLinks } from '../lib/guides-parser.mjs';

const game = process.argv[2];
if (!game || game.includes('/') || game.startsWith('--')) {
  console.error('usage: node src/pipeline/fetch-guides.mjs <game>');
  process.exit(1);
}
const refetch = process.argv.includes('--refetch');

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
