#!/usr/bin/env node
// On-demand upstream drift check -- run this BY HAND when you wonder whether
// the guides data needs a refresh. It never runs on a schedule: a poller
// against the upstream site is exactly the kind of background load this
// project refuses to normalise.
//
//   node src/pipeline/check-upstream.mjs <game>
//
// Compares, WITHOUT writing anything: the guide slug set and per-guide row
// counts the live site serves today vs the local guides.json capture. Rows
// are counted live via the same parser fetch-guides uses, so the numbers are
// the real ones -- the report is a decision aid, not a download.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fetchPageWithRetry } from '../lib/http.mjs';
import { dataDir } from '../lib/maps.mjs';
import { parseGuideLinks, parseGuidePage } from '../lib/guides-parser.mjs';

const game = process.argv[2];
if (!game || game.includes('/') || game.startsWith('--')) {
  console.error('usage: node src/pipeline/check-upstream.mjs <game>');
  process.exit(1);
}

const local = await readFile(path.join(dataDir({ game, slug: '' }), 'guides.json'), 'utf8')
  .then(JSON.parse)
  .catch(() => null);
if (!local) {
  console.error(`no local guides.json for ${game} -- nothing to compare (run fetch-guides.mjs first)`);
  process.exit(1);
}

const page = await fetchPageWithRetry(`https://mapgenie.io/${game}`);
if (page.status !== 200) {
  console.error(`game page returned ${page.status} -- inconclusive`);
  process.exit(1);
}
const liveSlugs = parseGuideLinks(await page.text(), game);
const localBySlug = new Map(local.guides.map((g) => [g.slug, g]));

const newGuides = liveSlugs.filter((s) => !localBySlug.has(s));
const goneGuides = [...localBySlug.keys()].filter((s) => !liveSlugs.includes(s));

let drift = newGuides.length + goneGuides.length;
console.log(`live guides: ${liveSlugs.length} | local capture: ${local.guides.length}`);
for (const s of newGuides) console.log(`  + new guide upstream: ${s}`);
for (const s of goneGuides) console.log(`  - guide gone upstream: ${s}`);

for (const slug of liveSlugs) {
  if (!localBySlug.has(slug)) continue;
  try {
    const r = await fetchPageWithRetry(`https://mapgenie.io/${game}/guides/${slug}`);
    if (r.status !== 200) { console.log(`  ? ${slug}: HTTP ${r.status} (inconclusive)`); drift += 1; continue; }
    const liveCount = parseGuidePage(await r.text(), { game, slug }).rows.length;
    const localCount = localBySlug.get(slug).rows.length;
    if (liveCount !== localCount) {
      drift += 1;
      console.log(`  ~ ${slug}: ${liveCount} rows live vs ${localCount} captured (${liveCount > localCount ? '+' : ''}${liveCount - localCount})`);
    }
    await new Promise((res) => setTimeout(res, 1200)); // paced, same as fetch-guides
  } catch (e) {
    console.log(`  ? ${slug}: ${e.message} (inconclusive)`);
    drift += 1;
  }
}

console.log(drift === 0
  ? 'UP TO DATE: the live site matches the local capture on every checked dimension.'
  : `DRIFT DETECTED (${drift} signals) -- a refresh is worthwhile: node src/pipeline/fetch-guides.mjs ${game} --diff`);
