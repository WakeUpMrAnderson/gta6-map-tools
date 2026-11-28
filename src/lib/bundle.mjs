// The bundle assembly core, split from src/pipeline/build-bundle.mjs so the
// decisions are testable without the registry, the repo checkout or the real
// archive (test/bundle.test.mjs drives it against a fixture tree): the CLI
// owns argument parsing and registry resolution, this module owns every rule
// that decides WHAT a bundle is.
//
// The bundle contract (see knowledge/architecture.md -- "The single-game
// bundle"): a viewer-only distribution for one game. index.html is a REWRITE,
// not a copy -- DEFAULT_MAP and the switcher fallback both name the bundle's
// game, otherwise the bundle boots into Hallownest and renders void. Both
// rewrites are verified; a missing literal is a hard error, never a silent
// bundle that 404s. Only viewer runtime files ship: the overlay pair, the
// tile pyramid, the marker sprite pair, mirrored pin media. catalog.json,
// hub.html, settings.html and the data dir's rebuild inputs stay out.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic.mjs';

/** The index.html literals the rewrite targets -- exported for the tests. */
export const VIEWER_REWRITES = (defaultKey, title) => ([
  [`const DEFAULT_MAP = 'hollow-knight/hallownest';`, `const DEFAULT_MAP = '${defaultKey}';`],
  [`<option value="\${DEFAULT_MAP}">Hallownest</option>`,
   `<option value="\${DEFAULT_MAP}">${title}</option>`],
  // The bundle has no hub: strip the WHOLE panel div, not just the link --
  // an empty .panel renders as a loose pill at the top of the column.
  [`<div class="panel" id="hubPanel">
    <a href="hub.html" class="btn" title="Open Map Hub">← Hub</a>
  </div>`, ``],
]);

/**
 * The two verified index.html rewrites. Throws naming the missing literal:
 * a bundle that still points at Hallownest renders void, which is worse than
 * a refused build. Pure on a string so the tests can strip literals.
 */
export function rewriteViewerIndex(indexHtml, defaultKey, title) {
  let out = indexHtml;
  for (const [from, to] of VIEWER_REWRITES(defaultKey, title)) {
    if (!out.includes(from)) {
      throw new Error(`bundle rewrite failed: literal not found in viewer index.html:\n  ${from}`);
    }
    out = out.replace(from, to);
  }
  return out;
}

function* walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) yield* walk(p);
    else yield p;
  }
}

const countTree = (dir) => (fs.existsSync(dir) ? [...walk(dir)].length : 0);

/**
 * Assemble the bundle for `maps` (registry-shaped entries with game/slug/
 * title/pageUrl) out of `archiveRoot` into `dest`, using the viewer shell
 * `viewerIndex` (the repo's tracked out/viewer/index.html). Returns the
 * summary the CLI prints and the manifest persists. Every rule that decides
 * what ships lives here; the CLI decides WHICH maps.
 */
export async function assembleBundle({ maps, viewerIndex, archiveRoot, dest, webpTiles = false, pwa = false }) {
  const first = maps[0];
  const defaultKey = `${first.game}/${first.slug}`;
  fs.mkdirSync(dest, { recursive: true });

  let filesCopied = 0;
  let bytesCopied = 0;
  const copyFile = (src, rel) => {
    const dst = path.join(dest, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    filesCopied += 1;
    bytesCopied += fs.statSync(src).size;
  };
  const copyTree = (src, rel) => {
    if (!fs.existsSync(src)) return;
    fs.cpSync(src, path.join(dest, rel), { recursive: true });
    for (const f of walk(path.join(dest, rel))) {
      filesCopied += 1;
      bytesCopied += fs.statSync(f).size;
    }
  };

  // Viewer shell: rewritten, not copied verbatim (the rewrites ARE the point).
  const rewritten = rewriteViewerIndex(fs.readFileSync(viewerIndex, 'utf8'), defaultKey, first.title);
  fs.mkdirSync(path.join(dest, 'viewer'), { recursive: true });
  await writeFileAtomic(path.join(dest, 'viewer', 'index.html'), rewritten);
  filesCopied += 1;
  bytesCopied += Buffer.byteLength(rewritten);

  // The switcher feed, filtered to this game (the switcher hides for
  // single-map games; under file:// the fetch fails and the rewritten
  // fallback option takes over).
  await writeFileAtomic(path.join(dest, 'viewer', 'maps-index.json'), JSON.stringify({
    maps: maps.map((m) => ({ key: `${m.game}/${m.slug}`, game: m.game, slug: m.slug, title: m.title })),
    defaultMap: defaultKey,
  }, null, 2));

  const perMap = [];
  let webpConverted = 0;
  let webpSaved = 0;
  for (const m of maps) {
    let payload = JSON.parse(fs.readFileSync(path.join(archiveRoot, 'viewer', 'maps', m.game, m.slug, 'overlay.json'), 'utf8'));
    copyTree(path.join(archiveRoot, 'tiles', m.game, m.slug), path.join('tiles', m.game, m.slug));

    // --webp-tiles: convert the bundle's tile pyramid to WebP and drop the
    // JPEGs. The archive keeps its canonical JPEGs; this is bundle-only
    // derived data. One JPEG per tile, converted in place; progress every
    // 2000 tiles (65k tiles took ~24 min measured, ~135 MB saved).
    if (webpTiles) {
      const sharp = (await import('sharp')).default;
      const tileDir = path.join(dest, 'tiles', m.game, m.slug);
      const jpgs = [...walk(tileDir)].filter((f) => f.toLowerCase().endsWith('.jpg'));
      let done = 0;
      const t0 = Date.now();
      for (const jpg of jpgs) {
        const webpPath = jpg.slice(0, -4) + '.webp';
        const jpgSize = fs.statSync(jpg).size;
        await sharp(jpg).webp({ quality: 82, effort: 2 }).toFile(webpPath);
        fs.rmSync(jpg);
        webpConverted += 1;
        webpSaved += Math.max(0, jpgSize - fs.statSync(webpPath).size);
        done += 1;
        if (done % 2000 === 0) console.log(`  webp ${done}/${jpgs.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
      }
      payload = { ...payload, tileExt: 'webp' };
    }
    for (const f of ['overlay.js', 'overlay.json']) {
      const body = f === 'overlay.js'
        ? `window.__OVERLAY__ = ${JSON.stringify(payload)};\n`
        : JSON.stringify(payload);
      const dst = path.join(dest, 'viewer', 'maps', m.game, m.slug, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      await writeFileAtomic(dst, body);
      filesCopied += 1;
      bytesCopied += Buffer.byteLength(body);
    }
    // The marker sprite pair is the only data-dir file the viewer loads.
    // markers.js is the SCRIPT flavour of markers.json: a file:// page has an
    // opaque origin -- sibling fetch() AND sync XHR both fail in Chrome -- so
    // the frame map must arrive as <script src> (window.__MARKERS__), exactly
    // like overlay.js. Without it every pin draws as a dot in the bundle.
    for (const f of ['markers.json', 'markers.png']) {
      const src = path.join(archiveRoot, 'data', m.game, m.slug, f);
      if (fs.existsSync(src)) copyFile(src, path.join('data', m.game, m.slug, f));
    }
    const markersJson = path.join(archiveRoot, 'data', m.game, m.slug, 'markers.json');
    if (fs.existsSync(markersJson)) {
      const body = `window.__MARKERS__ = ${fs.readFileSync(markersJson, 'utf8')};\n`;
      await writeFileAtomic(path.join(dest, 'data', m.game, m.slug, 'markers.js'), body);
      filesCopied += 1;
      bytesCopied += Buffer.byteLength(body);
    }
    const media = path.join(archiveRoot, 'media', m.game, m.slug);
    if (fs.existsSync(media)) copyTree(media, path.join('media', m.game, m.slug));

    perMap.push({
      key: `${m.game}/${m.slug}`,
      title: m.title,
      tileSets: payload.tileSets ?? [],
      pins: (payload.points ?? []).length,
      tiles: countTree(path.join(dest, 'tiles', m.game, m.slug)),
      media: countTree(media),
    });
  }

  // PWA wrapper (bundle-only, HTTP-only at runtime): a manifest for
  // installability and a cache-first service worker so the map, once loaded,
  // works offline even served over a flaky connection. file:// registration
  // is guarded away in the viewer.
  if (pwa) {
    await writeFileAtomic(path.join(dest, 'manifest.webmanifest'), JSON.stringify({
      name: `${first.game} offline map`,
      short_name: first.title,
      start_url: './viewer/index.html',
      display: 'standalone',
      background_color: '#0a0a0c',
      theme_color: '#0a0a0c',
    }, null, 2));
    // Cache-first service worker: every same-origin GET stores on first use,
    // so a fully-loaded map keeps working offline even when served over a
    // flaky connection. file:// pages never register it (guarded in viewer).
    await writeFileAtomic(path.join(dest, 'sw.js'), `const CACHE = '${first.game}-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const hit = await cache.match(e.request);
    if (hit) return hit;
    const res = await fetch(e.request);
    if (res.ok) cache.put(e.request, res.clone());
    return res;
  }).catch(() => caches.match(e.request)));
});
`);
    // Wire the manifest into the bundle's viewer shell (the SW registration
    // already lives in the shell, guarded to http/https).
    let shell = fs.readFileSync(path.join(dest, 'viewer', 'index.html'), 'utf8');
    if (shell.includes('</head>')) {
      shell = shell.replace('</head>', '<link rel="manifest" href="../manifest.webmanifest"></head>');
      fs.writeFileSync(path.join(dest, 'viewer', 'index.html'), shell);
    } else {
      console.warn('WARNING: viewer shell has no </head> -- manifest link not injected');
    }
    filesCopied += 2;
  }

  const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  const gb = (n) => `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;

  // The written guides (fetch-guides.mjs output) ship as a script payload:
  // file:// pages cannot fetch(), and the viewer injects this as
  // window.__GUIDES__ -- the overlay.js/markers.js transport.
  const guidesJson = path.join(archiveRoot, 'data', first.game, 'guides.json');
  if (fs.existsSync(guidesJson)) {
    const src = fs.readFileSync(guidesJson, 'utf8');
    fs.mkdirSync(path.join(dest, 'viewer', 'guides'), { recursive: true });
    await writeFileAtomic(path.join(dest, 'viewer', 'guides', `${first.game}.js`),
      `window.__GUIDES__ = ${src};\n`);
    filesCopied += 1;
    bytesCopied += Buffer.byteLength(src) + 22;
  }

  const readme = `# ${first.game} offline map

An offline, single-game mirror of MapGenie's interactive map for **${first.title}**
with its guides -- every location category, description and pin image the
mirror captured at build time. No server, no install: open
\`viewer/index.html\` in any browser (works from disk, \`file://\`, or any
static file server).

- **Contents:** ${perMap.map((m) => `${m.pins} locations, ${m.tiles.toLocaleString()} tiles`).join('; ')}
- **Size:** ${mb(bytesCopied)} (${gb(bytesCopied)})
- **Built:** ${new Date().toISOString()} by [mapgenie-offline](https://github.com/WakeUpMrAnderson/mapgenie-offline) \`build-bundle.mjs\`

## Attribution

All map tiles, location data, icons and pin images are the property of
MapGenie.io (Magic Lamp Technologies Limited), an IGN Entertainment brand,
with map artwork derived from the underlying game. This repository is a
personal offline copy for individual use and is **not licensed for
redistribution** -- if you are not the person who built it, use the upstream
site instead: <https://mapgenie.io>.
`;
  await writeFileAtomic(path.join(dest, 'README.md'), readme);
  filesCopied += 1;

  const manifest = {
    game: first.game,
    maps: perMap,
    defaultMap: defaultKey,
    generatedAt: new Date().toISOString(),
    archiveRoot,
    files: filesCopied,
    bytes: bytesCopied,
  };
  await writeFileAtomic(path.join(dest, 'bundle-manifest.json'), JSON.stringify(manifest, null, 2));

  return { perMap, files: filesCopied, bytes: bytesCopied };
}
