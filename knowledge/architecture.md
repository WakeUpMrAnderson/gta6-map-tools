# Architecture

How the offline mapgenie.io archive is put together. Four maps are registered
today (Hallownest, Caribbean Sea, Kiyomizu-dera Temple, Kyoto Imperial Palace);
the shape is built so another map is a data change, not a code change — and the
hub can add one without touching source at all.

---

## The shape of it

Three moving parts: a **registry** that names every archived map, and two
independent pipelines — tiles and overlays — that meet at the viewer.

```
  LIVE SITE (once)                                          LOCAL (forever)
  ───────────────                                           ────────────────
  mapgenie.io page
    ├─ window.mapData ──► src/lib/scrape.mjs                    out/tiles/<tilePath>/
    │     (layers, groups,     (brace scan)                   └─ z8..z14, 2 layers
    │      categories, icons)                                    10,154 JPEGs
    │                                                             ▲
    ├─ /api/v1/maps/725/data ──► src/pipeline/fetch-data.mjs                   │
    │     (43 regions, 979 pins,    │                             │
    │      18 of them legend roots) ▼                             │
    │                        out/data/<game>/<slug>/              │
    │                              map-data.json     regions.json │
    │                              pins.json        markers.{json,png}
    │                              page-map-data.json           │
    │                                   │                       │
    │                                   ▼                       │
    │                      src/pipeline/build-viewer-data.mjs                │
    │                        └─ src/lib/overlay.mjs (lng/lat ─► z14 tile units)
    │                                   │                       │
    │                                   ▼                       │
    │            out/viewer/maps/<game>/<slug>/overlay.{json,js} │
    │                              │     (legacy copies at       │
    │                              ▼      out/viewer/ for the    │
    │                        out/viewer/index.html               │
    │                              ◄──────────────────  src/server/serve.mjs
    │                                                  (localhost:8899)
    └────── src/pipeline/mirror.mjs ──► src/lib/tiles.mjs ──► out/tiles/
             (download)     (plan+verify)
```

The **tile half** and the **overlay half** share nothing but the coordinate
system. Tiles are raster JPEGs fetched from a CDN; regions and pins come from a
JSON API and are projected into the *same* z14 tile coordinate space so they
line up on the canvas. Both halves are driven by one thing: a map key.

---

## The registry (`src/lib/maps.mjs`)

The single source of per-map truth. A **map key** is `<game>/<slug>` — e.g.
`hollow-knight/hallownest` — and it is also the on-disk namespace under `out/`.
An entry is a block of measured facts and nothing else:

| Field | Meaning | Verified how |
|---|---|---|
| `id`, `game`, `slug`, `title`, `pageUrl` | identity | `src/pipeline/fetch-data.mjs` cross-checks `id` against the page's own `window.mapData.map.id` on every fetch |
| `tilePath`, `tileSets`, `axis` | where tiles live on the CDN and the URL segment order (`'xy'` keys {z}/{x}/{y}, e.g. caribbean-sea; `'yx'` is the implicit default) | measured from the site's own per-map URL template — a wrong axis transposes the whole map ([bugs-and-fixes.md](bugs-and-fixes.md)) |
| `zoomMin` / `zoomMax` | mirrored zoom range (8..14) | measured |
| `zUsable` | lowest zoom whose real content fills a viewport (12) | measured — below it the rect is mostly void padding |
| `rect` | true tile extent at `zoomMax` | ring expansion: rings d=1..6 held real tiles, ring d=7 was entirely 403 |

There is no discovery at runtime. `getMap(key)` returns one entry (defaulting
to `DEFAULT_MAP`), `allMaps()` returns every entry, and the path helpers —
`dataDir`, `overlayDir`, `mediaDir`, `manifestPath` — are the only place an
`out/...` path is ever invented, so no script makes up its own layout.

`src/lib/config.mjs` holds only what every map shares: the CDN bases, browser
headers, concurrency, retry count. Anything that varies per map lives in the
registry.

---

## Map-keyed scripts

The three data scripts all take map keys and never hardcode a map:

```
node src/pipeline/mirror.mjs [key...] [--verify]      # no keys = every registered map
node src/pipeline/fetch-data.mjs [map-key] [--page saved.html] [--api saved.json]
node src/pipeline/build-viewer-data.mjs [map-key]     # no key = DEFAULT_MAP
```

Adding a map means adding a registry entry — no script edits. Two tools make
that entry; they are not map-keyed, they are how a key comes to exist (full
story in [tile-pipeline.md](tile-pipeline.md#adding-another-map)):

- **`src/pipeline/list-maps.mjs`** — fetches `https://mapgenie.io/sitemap.xml` and prints
  every published map grouped by game — 779 maps across 263 games when
  measured, 2026-10. The ground truth for "does a map exist"; on HTTP 701 it
  prints the browser-save fallback hint and exits 1.
- **`src/pipeline/measure.mjs <page-url>`** — measures one map against the live CDN and
  prints a ready-to-paste registry entry: ring expansion per tile set from the
  page's own start coordinate, void-edge trimming to the content bbox
  (`src/lib/rect.mjs`, modal-md5), intersection of the per-set rects, an md5
  content census to pick `zUsable`, and a refusal for rects that touch a world
  edge. It never edits `src/lib/maps.mjs`, and re-measuring a registered map is
  cross-checked against its entry and refused on upstream drift
  (`--drift-ok` bridges the one-time trim transition).
- **`src/pipeline/census-size.mjs <map-key>`** — measures a never-downloaded map's exact
  size over the CDNs (HEAD every planned tile and every pin-image URL) and
  writes it to `out/viewer/size-index.json`; see
  [the catalog section](#catalog-catalogjson) for why this replaced the old
  per-location estimate.
- **`src/pipeline/measure-all.mjs`** — the one-time sweep that runs census-size's rules over
  every unmirrored sitemap map (BACKLOG 4): per map it resolves id + start
  coordinate from the maps API list and the detail endpoint, takes tile sets
  from the page's `window.mapData` (falling back to a candidate-set probe when
  the WAF refuses the page), discovers the extent HEAD-only (ring walk to the
  403 boundary, then a low-zoom modal-md5 trim — the only body GETs), and runs
  the same exact census into the size index. Refusals (no seed, no content,
  world edge, >1% errors, per-map wall budget) append to
  `out/viewer/sweep-log.json` and retry next run; completed entries and
  registry maps are skipped, so re-running is a no-op. The shared core lives in
  `src/lib/sweep.mjs`.

---

## The canonical coordinate system

Everything in the viewer works in **fractional z14 tile units**.

- `x` and `y` are tile indices at zoom 14. Tile `(x, y)` spans `[x, x+1) × [y, y+1)`.
- The viewer's `cx` / `cy` are the centre of the viewport in those units.
- `zoom` is **fractional**: 14 means 1 tile = 256 px, 12 means 1 tile = 64 px.

Overlays are pre-converted at build time to the map's `zoomMax` tile units —
14 for the one registered map — so the two systems coincide today.

Screenspace conversions (all in `index.html`):

| Quantity | Formula |
|---|---|
| px per z14 unit | `TILE * 2^(zoom - Z_MAX)` |
| px per tile at LOD `z` | `TILE * 2^(zoom - z)` |
| z14 tile → z14 units | `x << (Z_MAX - z)` |
| z14 tile → screen px | `(z14x - cx) * pxPerUnit + W/2` |

That last row is where the project's worst bug lived — see
[bugs-and-fixes.md](bugs-and-fixes.md#the-critical-zz14-unit-bug).

---

## Layers

### 1. Tile pipeline (`src/pipeline/mirror.mjs` → `src/lib/tiles.mjs`)

Deterministic and resumable. `buildPlan(map)` enumerates every tile in the
map's `rect` for every zoom and tile set; `downloadPlan()` fetches them
concurrently with `.part` files, retries and a size-aware resume gate;
`verifyDisk()` compares disk against plan, requiring a complete JPEG frame
**and** the manifest's recorded byte count. Every run leaves a manifest at
`out/manifests/<game>/<slug>.json` recording expected vs present, per-tile
sizes, and any missing/corrupt/sizeMismatch paths; the download line reports
`re-verified` vs `refetched`. All writes — tiles, pin images, data JSON, the
manifest — are atomic (`.part` + rename via `src/lib/atomic.mjs`).

No discovery at runtime. The plan is a pure function of the registry entry —
its `rect`, `tileSets` and zoom range.

### 2. Overlay pipeline (`src/pipeline/fetch-data.mjs` → `src/lib/overlay.mjs` → `src/pipeline/build-viewer-data.mjs`)

`src/pipeline/fetch-data.mjs` pulls one map's API data and marker sprite into
`out/data/<game>/<slug>/`, plus — via `src/lib/scrape.mjs` — the page's
`window.mapData`, saved as `page-map-data.json`. That page blob carries the
groups/categories tree and sprite icon names the API response omits; without it
the viewer has no category sidebar and layer labels fall back to raw tile-set
keys. If the site's WAF refuses the direct fetch (HTTP 701), the script says so
and takes `--page`/`--api` browser-saved files instead — see
[tile-pipeline.md](tile-pipeline.md#when-the-site-refuses-the-701-fallback).

`src/lib/overlay.mjs` converts lng/lat polygons and pins into the map's `zoomMax`
tile units; `buildOverlay(dataDir, zMax)` takes the projection zoom as an
argument, so there is exactly one zoom authority per map: the registry.

`src/pipeline/build-viewer-data.mjs` emits both consumable formats per map — **`overlay.json`**
(fetched at runtime, works over HTTP) and **`overlay.js`** (assigns
`window.__OVERLAY__`, works over `file://` too) — under
`out/viewer/maps/<game>/<slug>/`. The two flavours exist because the hosting
modes fail differently ([viewer.md](viewer.md#file-support)). **Phase 4 removed
the legacy copy at `out/viewer/overlay.{json,js}`** — the viewer now loads
per-map payloads exclusively via hash routing (`#map=<game>/<slug>`).

---

## Map Hub Dashboard (Phase 5)

A standalone management UI at `out/viewer/hub.html` for browsing, adding, and
monitoring maps.

### Components

| Component | Path | Purpose |
|-----------|------|---------|
| Hub page | `out/viewer/hub.html` | Apple-style dark mode dashboard (vanilla JS, IIFE) |
| Catalog data | `out/viewer/catalog.json` | Generated from sitemap + saved pages |
| Server API | `src/server/serve.mjs` | Extended with REST + SSE endpoints |
| Build script | `src/pipeline/build-catalog.mjs` | Generates catalog.json |

### Catalog (`catalog.json`)

Generated by `src/pipeline/build-catalog.mjs` from:
- `sitemap.xml` → game/map enumeration (779 maps / 263 games)
- `api/v1/maps` → `locations_count` per map (used for the size estimate)
- Local disk check (`out/viewer/maps/<game>/<slug>/overlay.json`) → status: not-added / ready

Per **game**, `thumbnail` is the site's own game-card asset:
`media.mapgenie.io/v2/assets/prod/games/<game>/gamecard.jpg`, probed with **GET**
because the media CDN answers 403 to HEAD even for keys that exist. Fallbacks in
order: `v2/gamecard.jpg`, `logo-512.png`, then the map's `preview.jpg` — which is
the map hero image, not a game cover, so it is a last resort. Anything still
unresolved is read from the game page's `card-img-top game-card-img` src or its
`og:image`. Resolved URLs are cached in `out/viewer/thumbnails-v2.json` (the v1
cache held map previews and is never reused).

Per **map**, `sizeBytes` is measured or absent — never estimated
(exact-or-nothing, since 2026-10-24):
- **`sizeSource: "census"`** — a complete entry in `out/viewer/size-index.json`
  (written by `src/pipeline/census-size.mjs`, `src/lib/size.mjs`): tiles + media measured over
  the CDNs via HEAD `Content-Length` (byte-exact, verified 68/68), plus a
  documented data/viewer allowance. This is the canonical number.
- **`sizeSource: "disk"`** — the map is ready but not censused, so the four
  `out/` directories are walked and summed.
- **`null`** — neither exists; the hub shows `—` with "Not yet measured".

The old `1.5 MB + locations × 75 KB` estimate is deleted: it missed by 9–12×
because media bytes per location are statistically unpredictable across games
(43 KB/loc on hallownest vs 350–450 KB/loc on photo-realistic maps). An
incomplete census entry (media unknown) also yields `null` — a partial number
is never shown. `locations` stays in the catalog as informational only.

### API Endpoints (src/server/serve.mjs)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/catalog` | Returns catalog.json |
| GET | `/api/status` | Returns status of all maps |
| POST | `/api/maps/:game/:slug/add` | Spawn measure → mirror → data → pins → build |
| POST | `/api/maps/:game/:slug/remove` | Delete `out/` data for map |
| POST | `/api/maps/:game/:slug/readd` | Remove then add |
| POST | `/api/maps/:game/:slug/cancel` | SIGTERM the running step for that map |
| POST | `/api/games/:game/download-all` | Queue every not-ready map of a game |
| POST | `/api/games/:game/cancel` | Cancel the game job and its in-flight map |
| GET | `/api/logs/:key` | SSE stream for live progress |

`key` in the logs route is `game/slug`, or `game:<game>` for the download-all job.

### How a job is cancelled

Every long operation owns the child processes it spawns (`runningChildren`,
keyed by map or job). Cancel adds the key to a `cancelled` set and SIGTERMs each
child; `runStep` rejects with `CancelledError` at the next `close`, and the stage
loop stops there. Partial tiles are deliberately **left on disk** — `src/pipeline/mirror.mjs`
is resumable, so a later Download continues instead of refetching. The map then
reports `not-added` / `cancelled` rather than `error`.

Each cancelled key is deleted from the `cancelled` set before that map starts, so
a retry after Cancel actually runs instead of aborting immediately.

### Child processes are hidden

Windows gives a spawned process its own console window unless it is told
otherwise. Both `spawn` sites therefore pass `windowsHide: true`:

- `src/server/serve.mjs` — the measure/mirror/fetch/build steps of a download
- `src/scripts/ctl.mjs` — the detached server

Without it, every Download flashed a terminal window per step. The child's
output is still read through the pipes in `src/server/serve.mjs`, so the log stream and
the progress parsing are unaffected.

### Progress

Step output already prints `(NN%)`. `runStep` accepts `base`/`span` and rescales
that percentage into an overall band (measure 3–5%, tiles 5–75%, data 80%, pin
images 88–94%, overlay 95%), so the bar advances during a 9-minute tile download
instead of jumping between stages.

### Hub UI Features

- **Game grid**: cover image + name, with every map listed under it
- ****: debounced (150 ms), filters both game and map names
- **Per-map row**: status badge, size (`~` when estimated), hairline progress bar
- **Per-map actions**: Download / Cancel / Re-download / Remove, plus **View**
- **Per-game action**: Download all / Cancel (games with more than one map)
- **View**: opens `/viewer/index.html#map=<game>/<slug>` in a new tab; shown only
  when the map is `ready`, because the overlay must exist for the viewer to load
- **Progress**: step output is rescaled into one overall bar per map and averaged
  per card; a 1 s `/api/status` poll drives it while any job is active
- **Reload-safe**: on load the hub re-reads `/api/status`, so a page refresh
  mid-download still shows live progress and Cancel instead of a stale Download
- **Log console**: collapsible (hidden by default), SSE streaming per key
- **State persistence**: localStorage (log visibility only)

### Apple Design Applied

- Dark mode only, system color scheme
- Translucent panels: `backdrop-filter: blur(20px) saturate(180%)`
- Critically damped springs (damping 1.0) for transitions
- 1:1 pointer-down feedback (scale 0.97)
- Reduced motion: cross-fades via `@media (prefers-reduced-motion)`

The payload carries the map's identity alongside the geometry (`key`, `game`,
`slug`, `title`, tile `base`, marker sprite paths, `zoomMin`/`zoomMax`/
`zUsable`, `rect`, `tileSets`, `layers`, `groups`); the build refuses to guess —
any converted point landing outside the mirrored rect is counted and flagged.
Pin images **are** mirrored now (`src/pipeline/fetch-pin-images.mjs` writes them to
`out/media/<game>/<slug>/`; the payload rewrites `p.img` only when the local
file exists and the panel falls back to a dot otherwise), and converted to
WebP before the payload build: the hub's add pipeline runs
`src/pipeline/optimize-images.mjs` between the pin fetch and
`build-viewer-data.mjs` (quality 80, replace-only-if-smaller, round-trip
verified, `okExit: [1]` so sharp-missing and no-media are skips, not add
failures — commit `caa8639`). Measured live on eastern-tokyo: 357 pins,
503 MB → 251 MB.

### 3. Viewer (`out/viewer/index.html`)

~870 lines, no dependencies. Plain canvas 2D. Tiles are `<img>` elements drawn in
sequence; regions are vector outlines and pins are `markers.png` sprite icons drawn
on top (dot fallback).

**Since Phase 3a (data-driven viewer):** all per-map constants (BASE, RECT,
Z_MIN/Z_MAX/Z_USABLE, TILE, LAYERS) are installed from the overlay payload by
`applyOverlay()`. The `ready` gate ensures nothing reads them before the payload
lands. Dynamic layer toggles are built from `payload.layers` (labels from the
page scrape). **Phase 4: hash routing** — the viewer reads the map key from
`#map=<game>/<map>` in the URL hash. A map switcher dropdown (`#mapSwitcherPanel`
/ `#mapSelect`) is populated from `maps-index.json` (generated by
`src/pipeline/build-viewer-data.mjs`). Changing the dropdown updates the hash; a `hashchange`
listener triggers `loadMap()` which injects a new `<script
src="maps/<key>/overlay.js">`. Per-map overlay loading at
`maps/<game>/<map>/overlay.{js,json}` is now the only mechanism. The legacy
single-map copies at `out/viewer/overlay.{js,json}` are removed.

Does **no** projection maths — `overlayXY()` is a single scale-and-translate.

**Phase 3b (feature parity) is done:** category sidebar built from
`payload.groups/categories` (checkbox + pin count per category, show/hide all,
name-click centres on the category's pins), marker icons drawn from `markers.png`
(`markers.json` frame map, file://-safe sync-XHR fallback, dot fallback), and a
search box over `title + desc` whose hits fly to the pin and open its panel.

---

## Why the split exists

The tile half and overlay half have completely different failure modes:

- Tiles are a **fixed, enumerable set**. "Did I get them all?" is answerable by counting
  files. A missing tile is a permanent, verifiable gap.
- Overlays are **API-derived and slow-changing**. They can fail to load and the map
  still looks fine, which is exactly how the `file://` bug hid for so long.

Keeping them separate made the tile side simple enough to verify exhaustively, and left
the fragile part (remote data) isolated to one function.

---

## The single-game bundle (`build-bundle.mjs`, 2026-11-28)

A standalone, viewer-only distribution for ONE game: no hub, no server, no
pipeline code — open `viewer/index.html` from disk (`file://` works via the
overlay.js payloads) or any static server. Built for private distribution:
a bundle carries MapGenie's copyrighted content (tiles, pin media,
descriptions), so it goes to a **private** repository with fresh history,
while the engine (this repo) stays public and code-only.

`node src/pipeline/build-bundle.mjs <game> [--map <slug>] [--dest <dir>]`
copies what the viewer loads and nothing else:

| Ships | Stays out |
|---|---|
| `viewer/index.html` — **rewritten**, not copied | `catalog.json`, `hub.html`, `settings.html` (hub-only) |
| `viewer/maps/<key>/overlay.{js,json}` | rest of `data/` (`map-data.json`, `pins.json` — rebuild inputs) |
| `tiles/<game>/<slug>/`, `media/<game>/<slug>/` | every other game's content |
| `data/<game>/<slug>/markers.{json,png}` + `markers.js` (script flavour — a `file://` page cannot `fetch()` or sync-XHR siblings, so every runtime JSON also ships as a `<script>` payload) | |
| `viewer/guides/<game>.js` — the written guides (`fetch-guides.mjs`), script flavour | |
| `viewer/maps-index.json` — filtered to the game | |

The rewrite is the load-bearing step: `DEFAULT_MAP` and the switcher
fallback both name the bundle's game, otherwise the bundle boots into
Hallownest and renders void. Both rewrites are **verified — a missing
literal refuses the build** (a silently-wrong bundle is worse than a failed
one). Rules live in `src/lib/bundle.mjs` (`test/bundle.test.mjs` pins them);
the CLI shell resolves the registry. The README carries the attribution
block: MapGenie.io (Magic Lamp Technologies / IGN Entertainment) owns the
content, personal offline use, not licensed for redistribution.

---

## Verification strategy

Three independent layers, because each catches what the others miss:

| Layer | Catches | Command |
|---|---|---|
| **Disk count** | missing/corrupt tiles | `node src/pipeline/mirror.mjs --verify` |
| **Content classification** | void padding vs real imagery | `node assemble-check.mjs 14` |
| **Rendered output** | tiles drawn in the wrong place | browser, instrumented `drawImage` |

The manifests under `out/manifests/` make the first layer diffable over time.

The third layer is the one that was missing for most of the project. Data completeness
and correct rendering are independent claims — see
[lessons.md](lessons.md).

---

## Dependencies

**Runtime: none — and that is policy, not accident.** A dependency must save
something *measured*: the repo deploys as `git clone` + node (no `npm install`,
no lockfile, no supply chain — the planned VPS sweep depends on that), and the
test suite runs in ~200 ms on builtins alone. The one sanctioned exception is
`sharp` for PNG→WebP pin conversion (~a third of the archive, BACKLOG 6); SOCKS
proxy support stays out while the HTTP proxy form works. The policy lives in
`AGENTS.md`.

**The viewer has no dependencies at all** — no MapLibre, no CDN, no framework. That was
deliberate: the site's own bundle calls out to `sb.scorecardresearch.com`,
`clarity.ms`, DoubleClick and GTM, so making *it* work offline was not viable. A
dependency-free canvas viewer was both simpler and more robust.

**Python was used early, then dropped.** `python -m http.server` repeatedly died under
the tool's background-process handling; `src/server/serve.mjs` (47 lines, stdlib only) replaced it.
