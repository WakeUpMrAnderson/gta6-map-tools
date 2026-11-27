#!/usr/bin/env node
// List every game/map mapgenie.io publishes, from the sitemap.
//
//   node list-maps.mjs
//
// One line per game, then a total. Exits 0 unless the fetch itself fails.
import { fetchWithRetry } from '../lib/http.mjs';

const WAF_HINT =
  'HTTP 701: the WAF refused this client (non-browser TLS). Open ' +
  'https://mapgenie.io/sitemap.xml in a real browser and save it, then retry ' +
  'later -- see knowledge/tile-pipeline.md "When the site refuses".';

const r = await fetchWithRetry('https://mapgenie.io/sitemap.xml');
if (r.status === 701) { console.error(WAF_HINT); process.exit(1); }
if (r.status !== 200) { console.error(`sitemap returned ${r.status}`); process.exit(1); }

// /<game>/maps/<slug>, nothing else (other <loc> entries are games pages etc).
const MAP_RE = /^https?:\/\/mapgenie\.io\/([a-z0-9-]+)\/maps\/([a-z0-9-]+)$/;
const byGame = new Map(); // game -> slug set, in sitemap order
for (const m of (await r.text()).matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)) {
  const hit = MAP_RE.exec(m[1].split('?')[0]);
  if (!hit) continue;
  if (!byGame.has(hit[1])) byGame.set(hit[1], new Set());
  byGame.get(hit[1]).add(hit[2]);
}

let maps = 0;
for (const [game, slugs] of byGame) {
  console.log(`${game}: ${[...slugs].join(', ')}`);
  maps += slugs.size;
}
console.log(`${maps} maps across ${byGame.size} games`);
