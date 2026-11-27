#!/usr/bin/env node
// Generate the offline viewer's per-map data file: legend regions + pins +
// category tree, pre-converted into tile coordinates so the viewer needs no
// projection code at runtime.
//
//   node build-viewer-data.mjs [map-key]   # default: lib/maps.mjs DEFAULT_MAP
//
// Writes out/viewer/maps/<game>/<slug>/overlay.{json,js}. Paths inside the
// payload are relative to the viewer page (out/viewer/index.html), which loads
// the file; from file:// the .js flavour works where fetch() of .json is
// blocked, so both are always emitted.
import { createHash } from 'node:crypto';
import { outPath } from '../lib/paths.mjs';
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { buildOverlay } from '../lib/overlay.mjs';
import { dataDir, getMap, overlayDir, mediaDir, DEFAULT_MAP } from '../lib/maps.mjs';
import { writeFileAtomic } from '../lib/atomic.mjs';

const map = getMap(process.argv[2]);
const DATA = dataDir(map);
const OUTDIR = overlayDir(map);

const { legend, points } = await buildOverlay(DATA, map.zoomMax);

// Rewrite pin image URLs to the local mirror when a file exists on disk
// (out/media/<game>/<slug>/<id>.<ext>, written by fetch-pin-images.mjs),
// preferring <id>.webp when it is there: optimize-images.mjs (BACKLOG 6)
// converts the mirrored pins to WebP, typically at a third of the bytes. The
// converter only writes a webp that round-trips to the source's dimensions
// AND came out strictly smaller, so a pin whose webp would not have been
// smaller keeps its original file and path -- exactly the fallback branch
// below. A pin with neither file on disk keeps the CDN url; the viewer's
// <img onerror> removes it and falls back to the dot marker, so a partial
// mirror degrades gracefully either way.
let localImgs = 0;
for (const p of points) {
  if (typeof p.img !== 'string' || !p.img.startsWith('http')) continue;
  // A url that starts with 'http' but does not parse must not crash the whole
  // build for one bad pin: the pin keeps its (broken) CDN url and the viewer's
  // <img onerror> already degrades that to the dot marker.
  let pathname;
  try {
    pathname = new URL(p.img).pathname;
  } catch {
    continue;
  }
  const m = /\.([a-zA-Z0-9]{2,4})(?:$|\?)/.exec(pathname);
  const ext = m ? m[1].toLowerCase() : 'bin';
  const stem = `${mediaDir(map)}/${p.id}`;
  if (existsSync(`${stem}.webp`)) {
    p.img = `../media/${map.game}/${map.slug}/${p.id}.webp`;
  } else if (existsSync(`${stem}.${ext}`)) {
    p.img = `../media/${map.game}/${map.slug}/${p.id}.${ext}`;
  } else {
    continue; // not mirrored at all: the CDN url stays, dot fallback covers it
  }
  localImgs++;
}

// Sanity: everything must land inside the mirrored tile extent, or the viewer
// would draw overlays where no tile exists.
const R = map.rect;
let outside = 0;
for (const r of legend) {
  for (const ring of r.rings) {
    for (const p of ring) {
      if (p.x < R.minX || p.x > R.maxX + 1 || p.y < R.minY || p.y > R.maxY + 1) outside++;
    }
  }
}
for (const p of points) {
  if (p.x < R.minX || p.x > R.maxX + 1 || p.y < R.minY || p.y > R.maxY + 1) outside++;
}

// Groups/categories with sprite icon names come from the page blob, not the
// API. If the scrape is missing, the viewer still gets a map -- just without a
// category sidebar, and with raw tile-set keys as layer labels.
const pageFile = `${DATA}/page-map-data.json`;
const page = existsSync(pageFile) ? JSON.parse(await readFile(pageFile, 'utf8')) : null;

const layers = map.tileSets.map((key, i) => ({
  key,
  label: page?.mapConfig?.tile_sets?.find((t) => t.path?.endsWith(key))?.name
    ?? page?.mapConfig?.tile_sets?.[i]?.name
    ?? key,
}));

// Per-layer real-tile lists, classified from the LOCAL mirror so the viewer
// never has to detect void padding at render time. It used to HEAD every
// upper-layer tile synchronously inside draw() -- blocking the frame on a
// network round trip per new tile, which made pan/zoom stutter badly on
// multi-layer maps (knowledge/viewer.md, "Performance").
//
// Void detection reuses probes/classify.mjs's modal-hash rule: within a
// (set, zoom) the byte-identical modal tile is the void placeholder, trusted
// only when it dominates >30% of >=4 present tiles. Tiles whose hash differs
// from the modal one are "real"; when no dominant hash exists the zoom has no
// void padding and every tile is real. The list is the compact side (Hallownest:
// ~620 real vs ~4450 void per set) and is keyed "z/x/y" in the viewer's own
// x/y order -- the mirror's segment order is per-map axis, decoded here.
//
// Only multi-set maps get the field: a single-set map can never stack a layer
// above another, so the list would be dead payload weight.
const realBySet = classifyRealTiles(map);
for (const l of layers) {
  if (realBySet?.[l.key]?.length) l.real = realBySet[l.key];
}

function classifyRealTiles(map) {
  if (map.tileSets.length < 2) return null;
  const root = outPath('tiles', map.tilePath);
  if (!existsSync(root)) return null;   // unmirrored: viewer keeps its fallback
  const out = {};
  for (const set of map.tileSets) {
    const setDir = `${root}/${set}`;
    if (!existsSync(setDir)) continue;
    const list = [];
    for (const zStr of readdirSync(setDir)) {
      const zDir = `${setDir}/${zStr}`;
      if (!Number.isInteger(Number(zStr))) continue;
      const entries = [];   // [segA, segB, md5]
      const counts = new Map();
      for (const segA of readdirSync(zDir)) {
        for (const f of readdirSync(`${zDir}/${segA}`)) {
          if (!f.endsWith('.jpg')) continue;
          const h = createHash('md5')
            .update(readFileSync(`${zDir}/${segA}/${f}`))
            .digest('hex').slice(0, 10);
          entries.push([segA, f.slice(0, -4), h]);
          counts.set(h, (counts.get(h) ?? 0) + 1);
        }
      }
      if (!entries.length) continue;
      const [modalHash, modalN] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      const hasVoid = entries.length >= 4 && modalN / entries.length > 0.3;
      for (const [segA, segB, h] of entries) {
        if (hasVoid && h === modalHash) continue;   // void: the viewer skips it
        // Mirror layout is <z>/<segA>/<segB>.jpg where segA=y unless the map's
        // axis is 'xy' -- decode back to the viewer's "z/x/y" key.
        const [x, y] = map.axis === 'xy' ? [segA, segB] : [segB, segA];
        list.push(`${zStr}/${x}/${y}`);
      }
    }
    if (list.length) out[set] = list;
  }
  return Object.keys(out).length ? out : null;
}

const groups = (page?.groups ?? []).map((g) => ({
  id: g.id,
  title: g.title,
  color: g.color ?? null,
  categories: (g.categories ?? []).map((c) => ({
    id: c.id,
    title: c.title,
    icon: c.icon ?? null,
    color: c.color ?? null,
  })),
}));

const payload = {
  key: map.key,
  game: map.game,
  slug: map.slug,
  title: map.title,
  // Relative to the viewer page (out/viewer/index.html), not this payload.
  base: `../tiles/${map.tilePath}/`,
  markers: {
    json: `../data/${map.game}/${map.slug}/markers.json`,
    png: `../data/${map.game}/${map.slug}/markers.png`,
  },
  zoomMin: map.zoomMin,
  zoomMax: map.zoomMax,
  // maxNativeZoom pattern (BACKLOG: zoom farther than the served pyramid):
  // UI zoom may continue to the page's DECLARED top while tile LOD clamps at
  // zoomMax -- mapgenie's own viewer upscales z14 tiles at castlevania's
  // declared z15 (the CDN 403s z15; measured 2026-11-05, src/lib/zooms.mjs).
  // Registry entries predating pageMaxZoom default to the served top.
  zoomUiMax: Math.max(map.zoomMax, map.pageMaxZoom ?? map.zoomMax),
  zUsable: map.zUsable,
  // URL segment order per the site's own template (registry `axis`); the
  // viewer builds tile paths with it. Default 'yx' matches every map whose
  // registry entry predates the field.
  axis: map.axis === 'xy' ? 'xy' : 'yx',
  rect: R,
  tileSets: map.tileSets,
  layers,
  groups,
  legend,
  points,
};

await mkdir(OUTDIR, { recursive: true });
// Atomic (BACKLOG 3): a build killed mid-write must not leave a truncated
// payload at the real path -- the resume gate and the viewer trust whatever
// sits there, so a partial overlay.json would survive every later re-run.
await writeFileAtomic(`${OUTDIR}/overlay.json`, JSON.stringify(payload));

// Also emit a JS file that assigns the same data to a global.
//
// WHY: opening index.html directly (file://) makes Chrome block fetch() of a
// sibling file -- the origin is opaque, so the request fails and the legend and
// pins silently vanish while tiles still render (img tags are not blocked the
// same way). A <script src> is not subject to that restriction, so loading the
// overlay this way works from BOTH file:// and http://.
//
// This file is generated, not hand-edited; the viewer prefers it and falls back
// to fetch('overlay.json') if it is absent.
await writeFileAtomic(`${OUTDIR}/overlay.js`, `window.__OVERLAY__ = ${JSON.stringify(payload)};\n`);

console.log(`=== ${map.key} ===`);
// Keep the hub's catalog statuses fresh after a build.
try {
  const { buildCatalog } = await import('./build-catalog.mjs');
  await buildCatalog();
} catch (e) {
  console.warn('Catalog regeneration failed: ' + e.message);
}
console.log(`legend regions: ${legend.length}`);
console.log(`pins:           ${points.length}`);
console.log(`groups/cats:    ${groups.length}/${groups.reduce((a, g) => a + g.categories.length, 0)}`);
for (const l of layers) {
  console.log(`layer ${l.key.padEnd(12)}: ${l.real ? l.real.length + ' real tiles (void pre-classified)' : 'no real list (single-set or unmirrored)'}`);
}
console.log(`points outside mirrored extent: ${outside} ${outside === 0 ? '(good)' : '<-- INVESTIGATE'}`);
const withDesc = points.filter((p) => p.desc).length;
console.log(`pins with descriptions: ${withDesc}`);
console.log(`pins with local images: ${localImgs} (rest keep CDN urls / dot fallback)`);
console.log(`written: ${OUTDIR}/overlay.json (http://)`);
console.log(`written: ${OUTDIR}/overlay.js  (file:// fallback)`);

