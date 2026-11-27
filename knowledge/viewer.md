# The viewer

`out/viewer/index.html` — ~1000 lines, no dependencies, no build step.

Plain canvas 2D. Tiles are `<img>` elements drawn in order; regions are vector outlines
and pins are `markers.png` sprite icons drawn on top (dot fallback).

**Phase 4 complete (map switcher + hash routing):** The viewer now uses `#map=<game>/<map>`
hash routing instead of `?map=` query params. A map switcher dropdown (`#mapSwitcherPanel` /
`#mapSelect`) is populated from `maps-index.json` at `out/viewer/maps-index.json`. Changing
the dropdown updates the hash; a `hashchange` listener reloads the new map's payload. The
legacy single-map copies at `out/viewer/overlay.{js,json}` are **removed**; `src/pipeline/build-viewer-data.mjs`
no longer writes them. Per-map overlay loading at `maps/<game>/<map>/overlay.{js,json}` is
now the only mechanism.

---

## Coordinate system

Everything is in **fractional z14 tile units**. `cx` / `cy` are the viewport centre in
those units; `zoom` is fractional (14 → 256 px per tile, 12 → 64 px per tile).

```js
const s     = TILE * Math.pow(2, zoom - Z_MAX);  // px per z14 UNIT
const scale = TILE * Math.pow(2, zoom - z);      // px per LOD-tile
```

Two conversion factors, and **conflating them was the project's worst bug**
([bugs-and-fixes.md](bugs-and-fixes.md#the-critical-z14-unit-bug)). `pxPerUnit()` exists
specifically so pan/wheel/dblclick have one source of truth.

| From | To | Formula |
|------|-----|---------|
| LOD `(z,x,y)` | z14 units | `x << (Z_MAX - z)` |
| z14 units | screen px | `(u - c) * pxPerUnit() + W/2` |

---

## Tile rendering

`draw()` iterates the tiles intersecting the viewport at the current LOD zoom, calls
`getTile()` for each, and `drawImage`s them.

**LOD selection** is `z = clamp(round(zoom), Z_MIN, Z_MAX)`, snapped to an integer so tiles
stay crisp, while `drawImage` is called with destination width
`TILE * 2^(zoom - z)` — so the fractional part of `zoom` scales the tile smoothly rather
than snapping. No popping.

**Tiles are drawn at a uniform 256px pitch at every zoom.** That is a consequence of
snapping LOD to `zoom`'s own integer: `tileOrigin()` places each tile's top-left and the
destination is `scale + 1`, so neighbouring tiles are always 256px apart regardless of
zoom. Zooming selects a *higher-resolution* tile set for the same on-screen size, rather
than magnifying the current one.

**Tile cache** is a `Map` keyed `set/z/y/x` holding an `HTMLImageElement` or `null`.
`getTile()` reserves the slot with `cache.set(k, null)` *before* dispatching `onload`, so
concurrent requests for the same tile don't stack. Returning `null` while in flight means
the tile is skipped this frame and picked up next one — no error, no placeholder.

**Exact-coverage window (Phase 3c).** The draw window is the smallest tile range that
covers the viewport: `floor(cxT − W/2/scale) .. ceil(cxT + W/2/scale) − 1` per axis
(with `cxT = cx / 2^(Z_MAX − zf)`). The old window padded `ceil(half) + 1` per axis,
which over-fetched ~4× per view (9×8 instead of ~5×3 at a typical viewport). Tiles
outside coverage still 404 — that is inherent to a bounded mirror — but the viewer now
requests only what it can draw.

**`absent` counts the current view, not the lifetime (Phase 3c).** `onerror` adds the
URL to a `dead` Set; each `draw()` recounts how many tiles in *this* window are dead and
reports `viewMissing` in the status line. The previous lifetime counter only grew, so
`278 absent out of 280` could show while sitting on fully-covered ground — the number
resets to `0` when you pan back to the mapped extent.

The cache is never evicted. That's deliberate: the whole pyramid is 10,154 JPEGs at
~3 KB each, so full-pyramid residency is bounded and cheap. Eviction would be premature.

---

## Performance (or: why pan/zoom used to stutter)

Hollow Knight is the only two-layer map in the archive, and with both layers on
it was unmissably laggy to pan and zoom. Two causes, both fixed:

1. **Void classification did blocking I/O inside `draw()`.** Layers above the
   bottom must skip void padding (it is opaque black — see
   `check-layer-conflict.mjs`), and that used to be a synchronous XHR HEAD per
   tile. Worse, the cache memoising it was declared *inside* `draw()`, so it was
   recreated every frame: every upper-layer tile was re-probed on EVERY frame —
   6–18 blocking requests per frame at typical viewports, starving input.
   Void is now classified at BUILD time: `src/pipeline/build-viewer-data.mjs` md5-hashes the
   local mirror and applies the modal-hash rule from `src/probes/classify.mjs`,
   implemented inline in `classifyRealTiles` (`src/pipeline/build-viewer-data.mjs:109`),
   per (set, zoom) — the byte-identical modal tile is void when it dominates >30% of
   ≥4 present tiles — then emits the compact side as `layers[].real`
   (Hallownest: ~620 real vs ~4450 void per set), and only for multi-set maps,
   since a single-set map can never stack a layer. `draw()` consults a Set and
   never touches the network; upper-layer void tiles are skipped without even
   being requested. The md5 rule is also per-map correct where the old
   `content-length === 2401` probe was Hallownest-specific. The sync HEAD
   survives as `isVoidTile()` — an IIFE-scoped fallback (cache hoisted out of
   `draw()`) for payloads predating the field.

2. **Per-frame allocations and lookups in the overlay pass.** 979 pins ×
   (`Math.pow` + array alloc + three chained Map lookups) per frame, the same
   again for legend rings, plus `stat.innerHTML` reparsed every frame. The
   projection is now inlined with one hoisted scale (`overlayXY()` remains for
   cold paths like click handlers), cat→sprite-frame resolution is flattened
   once into `FRAMES` (rebuilt on map apply and on sprite ingest), overlay
   checkboxes are cached element refs, and the status line writes only on
   change — into its own `#statTiles` span, which also stops `draw()` from
   clobbering the regions/pins line `applyOverlay()` appends to `#stat`.

---

## Overlays

`overlayXY(pt, zoom)` is the only projection in the viewer:

```js
const s = TILE * Math.pow(2, zoom - Z_MAX);
return [(pt.x - cx) * s + W / 2, (pt.y - cy) * s + H / 2];
```

Coordinates arrive **pre-projected** to tile units at the map's `zoomMax` (z14 for
Hallownest) by `src/lib/overlay.mjs` at build time, so the viewer never reimplements Web
Mercator.

`drawOverlay(zoom, scale)` draws, in order:

1. Region outlines — stroked polygons from `legend[].rings`. Each ring is an independent
   path; the outline is drawn as a closed polyline with `lineJoin: 'round'`. Stroke **and
   tinted fill fade with zoom** (2026-11-06): stroke alpha 0.55 at z10 easing linearly to
   a 0.06 floor by z13, fill 0.07 reaching 0 on the same curve, fixed 1.5px — the shapes
   are overview furniture and stop washing over the map art at hunting zoom, where the
   region label is what remains. The old style was constant `rgba(122,162,247,.85)`
   stroke with `lineWidth scale/90` (≈2.8–5.7px) over a constant 0.07 fill, loud exactly
   where users spend their time.
2. Region labels — `center` point, drawn only when the region is wider on screen than its
   text (otherwise the labels collide into noise).
3. Pins — **since Phase 3b, sprite icons** from `markers.png`, drawn with `drawImage`
   keyed by the pin's category `icon` (frame coords from `markers.json`), anchored
   bottom-centre so the sprite tip is the pin's true position. Falls back to a dot —
   radius `clamp(scale / 42, 2.5, 5)` with a dark outline — when the sprite sheet or
   that icon is missing. Cull margin widened to ±40/−50 px for the 33×44 sprites.

### The marker sprite pair

`markers.json` (the frame map: icon name → `{x, y, width, height}`) and
`markers.png` (the sheet) must be **the same scale**. The viewer draws each
frame at its raw pixel size, so a `@2x` sheet with a 1x frame map (or vice
versa) puts every pin in the wrong place or at the wrong size. `src/pipeline/fetch-data.mjs`
therefore saves the **1x** pair, even though the site itself loads `@2x` for
retina displays.

The asset path is per game and carries a version segment that changes with the
game's asset release:

| Game | Path |
|---|---|
| hollow-knight | `…/games/hollow-knight/markers/markers.json` |
| assassins-creed-freedom-cry | `…/games/assassins-creed-freedom-cry/markers/markers.json` |
| onimusha-way-of-the-sword | `…/games/onimusha-way-of-the-sword/markers/v38/markers.json` |

`extractMarkerBase()` in `src/lib/scrape.mjs` reads the real base out of the map
page rather than constructing it — a constructed path returns S3 `403` for
games whose assets are versioned. See
[bugs-and-fixes.md](bugs-and-fixes.md#the-403-that-was-a-wrong-path-not-a-block).

Regions are drawn as **outlines, not fills**. An early version filled them, which covered
~98% of the viewport in translucent colour and made low-zoom tile bugs nearly impossible
to see — including the 4× one.

### The overlay payload

`src/pipeline/build-viewer-data.mjs` writes each map's payload to
`out/viewer/maps/<game>/<slug>/overlay.{json,js}` and — for `DEFAULT_MAP` only — a legacy
copy at `out/viewer/overlay.{json,js}`, which is the pair this viewer actually loads.
The payload carries:

```jsonc
{
  "key": "hollow-knight/hallownest", "game": "hollow-knight",
  "slug": "hallownest", "title": "Hallownest",
  "base": "../tiles/hollow-knight/hallownest/",   // tile prefix, relative to index.html
  "markers": { "json": "../data/hollow-knight/hallownest/markers.json",
               "png":  "../data/hollow-knight/hallownest/markers.png" },
  "zoomMin": 8, "zoomMax": 14, "zUsable": 12,
  "rect": { "minX": 8128, "maxX": 8191, "minY": 8131, "maxY": 8189 },
  "tileSets": ["titles-v1", "clean-v1"],
  "layers": [ { "key": "titles-v1", "label": "Titles",   // display labels from the page
               // build-time void classification (multi-set maps only): the
               // flat "z/x/y" list of REAL tiles; anything absent is void
               // padding the viewer skips on layers above the bottom
               "real": ["9/509/509", "..."] },
             { "key": "clean-v1",  "label": "Clean", "real": ["..."] } ],
  "groups":  [ { "id": 2020, "title": "Points of Interest", "color": "597698",
                 "categories": [ { "id": 11852, "title": "Lifeblood Cocoon",
                                   "icon": "lifeblood_cocoon", "color": null } ] } ],
  "legend":  [ … region outlines, as before … ],
  "points":  [ … pins, as before … ]
}
```

**Pin photos are local since Phase 3c.** `points[].img` used to point at the
`media.mapgenie.io` CDN; `src/pipeline/fetch-pin-images.mjs` mirrors them to
`out/media/<game>/<slug>/<id>.<ext>` and the payload build rewrites `p.img` to the
relative `../media/...` path **only when the file exists** — an unmirrored pin keeps its
CDN URL, and the panel `<img onerror>` drops the image back to a plain dot header either
way. Nothing in the viewer reaches the network for pin art.

**Since Phase 3a (data-driven viewer), the viewer reads ALL of these fields.**
`applyOverlay()` installs every per-map constant from the payload:

- `BASE` ← `payload.base`
- `RECT` ← `payload.rect`
- `Z_MIN` ← `payload.zoomMin`, `Z_MAX` ← `payload.zoomMax`, `Z_USABLE` ← `payload.zUsable`
- `TILE` ← `payload.tileSize ?? 256` (platform default)
- `LAYERS` ← built from `payload.layers` (dynamic toggles with labels from the page scrape)

The `ready` gate ensures no code path reads these until the payload lands.

**Phase 3b wired the rest:**
- `groups`/`categories` → the category sidebar (`buildCategorySidebar()`), and `CATS`
  maps category id → `{title, icon}` for the pin loop
- `markers` → `loadMarkers()` loads `markers.png` as an `<img>` (file://-safe) and
  `markers.json` via `fetch()`, falling back to a synchronous XHR GET — the same
  file:// trick `isVoidTile()` uses. Either failing only costs icons: pins fall back to dots.
- `tileSets` — still only a fallback to derive the default layer list if `layers` is absent

---

## Interaction

| Gesture | Handler | Behaviour |
|---|---|---|
| Drag | `pointerdown/move/up` | Pan by `dx / pxPerUnit()` |
| Wheel | `wheel` | Zoom about the cursor (anchor-preserving); ctrl+wheel too |
| Double-click | `dblclick` | Zoom +1, anchor-preserving pan (s0/s1); no-op pan at `Z_MAX` |
| Pinch | `touchstart/move/end` | Two-finger zoom + pan |
| Click | `pointerup` | Hit-test pins, open description |
| Fit | `#fit` button | `fitZoom()` → z12 floor |
| Zoom ± | `#zin` / `#zout` / `#zoom` | Discrete steps |

All three gesture handlers convert screen deltas via `pxPerUnit()`. They previously used
the LOD tile scale, which made panning 4× too fast at z12 and caused a 124 px jump when
the wheel crossed a `.5` boundary.

**Double-click holds the clicked point exactly (Phase 3c).** The handler now uses the
wheel's anchor-preserving `s0`/`s1` algebra: capture `s0 = pxPerUnit()` before the zoom
step, apply `zoom = Math.min(Z_MAX, zoom + 1)`, then `cx += off/s0 − off/s1` (same for
`cy`) so the map point under the cursor is invariant — 0 drift, measured. The zoom clamps
at `Z_MAX` *and the pan only runs when the zoom actually changed*, so a double-click at
full zoom is a no-op instead of yanking the map out from under the cursor (which used to
break the 14px pin hit radius). History: `0b3064b` fixed the worst case (3× → 2× slide)
by zooming before panning; this removes the slide entirely.

**Hit-testing** walks `points` and picks the nearest within 14 px, but only when
`|dragDistance| < 5` so a pan doesn't open a description. Distance is computed at the
**true fractional** `zoom` — matching what `drawOverlay` uses. These two used different
zooms for most of the project, which made pins unclickable at every non-integer zoom
(z12.5, z13.5, z13.8).

---

## Controls

```
#mapSwitcherPanel  #mapSelect                     map switcher dropdown — Phase 4
#layerList         dynamic layer toggles (one per payload.layer, built by applyOverlay()) — Phase 3a
#searchPanel       #searchInput #searchResults     search box + results dropdown — Phase 3b
#catPanel          #catList #catBtns               category sidebar — Phase 3b
#catShowAll        #catHideAll                     show/hide every category at once
#lyrLegend         #lyrPins                        overlay toggles (legend, pins)
#fit               #zin  #zout  #zoom              view controls
#legendPanel       #legendList                     region sidebar — click centres, click again hides
#panel             #panelTitle #panelBody #panelClose  description panel
#stat                                             tile load statistics
```

**Map switcher (Phase 4):**
- Populated from `maps-index.json` (generated by `src/pipeline/build-viewer-data.mjs`)
- Dropdown change → `location.hash = 'map=<key>'`
- `hashchange` listener → reloads payload via `loadMap()`
- Works with browser back/forward and direct links

Phase 3b behaviour:
- **Category sidebar** — one checkbox (with pin count) per payload category under its group
  header. Checkbox toggles visibility (`hiddenCats`, checked by the pin loop via
  `catVisible()`); clicking the NAME calls `centreOnCategory()` — bbox centre + zoom to
  ~80% of the smaller axis, clamped to `[fitZoom(), Z_MAX]`, with a 32-unit span floor so
  a single pin doesn't slam to `Z_MAX`. Show/hide-all flips every checkbox to match.
- **Search** — substring over `title + desc`, min 2 chars, capped at 40 hits, restricted
  to visible categories (the pin loop's rule). Clicking a hit sets `cx/cy` to the pin,
  bumps zoom to at least `Z_MAX - 2`, opens the description panel and hides the dropdown;
  clicking outside the search panel (or Escape) closes it.
- **Stacking trap:** `.panel` has `backdrop-filter: blur(6px)`, which creates a stacking
  context — so `#searchResults`' own `z-index: 30` cannot escape `#searchPanel`, and
  `#catPanel` (a later sibling) painted over the dropdown, making results invisible and
  unclickable. Fixed by giving `#searchPanel { z-index: 40 }` so the whole panel context
  lifts above the sidebar.

---

## `file://` support

The viewer works when `index.html` is opened directly from disk, **and** over HTTP.

Chrome gives `file://` pages an opaque origin, which blocks sibling `fetch()`:

```
file://  → fetch('maps/.../overlay.json')  =  "Failed to fetch"   → 0 regions, 0 pins
http://  → fetch('maps/.../overlay.json')  =  200                 → 18 regions, 979 pins
```

So `src/pipeline/build-viewer-data.mjs` emits every payload in **both** flavours, per map, under
`out/viewer/maps/<game>/<slug>/` (Phase 4: no more legacy copy at `out/viewer/`):

| File | Mechanism | Works under |
|---|---|---|
| `maps/<game>/<slug>/overlay.json` | `fetch()` | HTTP only |
| `maps/<game>/<slug>/overlay.js` | `<script src>` → `window.__OVERLAY__` | **both** |

Load order: prefer `window.__OVERLAY__` (from `overlay.js`), fall back to fetching the JSON,
and if both fail say so **explicitly in the status bar** rather than rendering a bare map.

`<img>` tile requests are unaffected — images aren't subject to the same CORS restriction,
which is why the map appeared but the overlays didn't. That asymmetry is what made the
bug so confusing.

**Map selection (Phase 4):** The viewer reads the map key from `#map=<game>/<map>` in the
URL hash. A map switcher dropdown (`#mapSwitcherPanel` / `#mapSelect`) is populated from
`maps-index.json`. Changing the dropdown updates the hash; a `hashchange` listener triggers
`loadMap()` which injects a new `<script src="maps/<key>/overlay.js">`. This works under
both `file://` and `http://` because `<script src>` has no CORS restriction.

---

## Coverage by zoom

Measured by wrapping `ctx.drawImage` and inspecting `window.__viewer.stats()`.
**Viewport 1264×625** (the real canvas size — `innerWidth`×`innerHeight`, dpr 1),
centre `(8160, 8160.5)`, after the unit fix:

| zoom | LOD | dest px | pitch | expected pitch | in-viewport | of which real imagery |
|------|-----|---------|-------|----------------|-------------|----------------------|
| z11  | z11 | 257     | 256   | 32             | 316        | 121 |
| z12  | z12 | 257     | 256   | 64             | 48         | 82 |
| z13  | z13 | 257     | 256   | 128            | 411        | 736 |
| z14  | z14 | 257     | 256   | 256            | 359        | 164 |

**Pitch is a uniform 256px at every zoom** — correct, because the viewer clamps LOD to
the zoom's own integer and the destination size tracks the fractional zoom. Before the
fix, pitch was 1024px at z12 and 512px at z13.

dest = scale + 1` (257 rather than 256) is deliberate: a 1px overlap kills the
sub-pixel seams that otherwise appear between abutting tiles.

### Reading the coverage numbers

`real imagery` counts drawn tiles whose bytes are not the 2401-byte void placeholder
(verified by md5 against disk, not by file size alone).

The counts are **not** a "how much of the window is covered" measure, because the viewer
draws both layers and requests far more tiles than the window shows. Two separate things
are happening:

- **Drawn** counts every `drawImage` call, including tiles scrolled outside the canvas and
  the duplicated second layer.
- **`window-truth.mjs`** independently reports what the window contains: at 1710×1007 it
  measures **z12 = 47% imagery, z13 = 85%, z14 = 100%**, and `MISSING = 0` at every zoom.

So `MISSING = 0` is the load-bearing claim: **the mirror has no holes inside the viewer's
own request window at any zoom.** The visual sparseness at low zoom is the site's own
padding, not lost tiles.

---

## The maintenance drawer + ui-ux pass (BACKLOG 2/8, 2026-11-03/04)

The hub header's gear opens a right-hand slide-over with five sections:
Catalog (offline rebuild — provably zero network via a fetch-kill — and the
online update job), Thumbnails (paced, cancellable cover re-probe), Proxy
(settings.json is the single source of truth for spawned-download env),
Verify (per-map/per-game jobs writing disk records under
`out/.state/verify/`), and Storage (exact per-map bytes, stacked
tiles/media/data bars scaled to the largest map). A global busy-lock
registry answers 409 `{error:'busy',current}` for every conflicting op.

The hub wears the same Tokyo Night palette as the map viewer (`#0a0a0c` /
`#7aa2f7` / `#d8d8dc`) — the viewer's palette won by decision. Game cards
collapse their map lists to three rows behind a fixed-height toggle, rows
stack actions on their own line, and skeleton cards pulse while the catalog
loads. The Activity console collapses via a chevron with a max-height
spring (the old `display:none` snap was unanimated), and its Close button
is gone — the chevron and the header's Logs button cover it.

The map viewer gained: keyboard navigation (arrows/WASD pan, +/- zoom, F
refit — skipped while typing), a bottom-right HUD with live zoom/centre, a
map switcher scoped to the current game's DOWNLOADED maps that hides for
single-map games (`maps-index.json` is regenerated by build-catalog and
filtered to status 'ready' — it had been an orphaned Phase-4 stub), and a
styled `← Hub` link. serve binds 127.0.0.1 only and sends
`Cache-Control: no-cache` for static files — a heuristically cached
hub.html showed stale UI for whole sessions.

## Map Hub Dashboard (Phase 5)

A standalone management UI at `out/viewer/hub.html` for browsing the full 263-game catalog
and managing offline maps. The server's root path serves it (`/` → `hub.html`).

### Features

- **Tabs**: *All games* (the full catalog) and *Downloaded* (only maps with
  catalog status `ready`; a game with no ready maps renders no card). The active
  tab persists in `localStorage['hubTab']` and the filter box applies to both
  tabs, with a per-tab empty-state message. The game-level Download-all button
  renders only on *All games*, because its state is computed from maps the
  Downloaded tab hides.
- **Catalog view**: every game with its own cover art, and every map listed beneath it
- **Search**: debounced (150 ms) filter across game and map names
- **Map status**: Not downloaded / Downloading / Building / Removing / Ready / Error
- **Sizes**: per-map download size, measured on disk when ready and estimated
  otherwise; estimates are prefixed `~` and explained by a tooltip
- **Actions**: Download / Cancel / Re-download / Remove per map, Download all / Cancel
  per game, and **View** for a ready map
- **Progress**: a hairline bar per map row plus an averaged bar per game card
- **Log console**: collapsible panel (hidden by default), SSE streaming per job

### The View button

A ready map's row gains a **View** link to
`/viewer/index.html#map=<game>/<slug>`, opened in a new tab. Two details matter:

- The path is absolute (`/viewer/index.html`), because the hub itself is served at
  `/`; a relative `index.html` would resolve to `/index.html` and 404.
- The key is HTML-escaped but **not** `encodeURIComponent`-ed. The viewer's hash
  pattern is `/^map=([a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)$/`, which requires a
  literal `/`; percent-encoding it to `%2F` silently falls back to `DEFAULT_MAP`.

The anchor is not caught by the row's click handler (that matches only
`button[data-role]`), so clicking View never starts or cancels a download.

### Architecture

| Component | Path | Purpose |
|-----------|------|---------|
| Hub page | `out/viewer/hub.html` | Apple-style dark mode dashboard (vanilla JS, IIFE) |
| Catalog data | `out/viewer/catalog.json` | Generated from sitemap + saved pages |
| Server API | `src/server/serve.mjs` | REST + SSE endpoints |
| Build script | `src/pipeline/build-catalog.mjs` | Generates catalog.json |

### Catalog (`catalog.json`)

Generated by `src/pipeline/build-catalog.mjs` from:
- `sitemap.xml` → game/map enumeration (779 maps / 263 games)
- `api/v1/maps` → `locations_count`, used for the size estimate
- Local disk check (`out/viewer/maps/<game>/<slug>/overlay.json`) → status

Covers come from the site's own game-card asset
(`media.mapgenie.io/v2/assets/prod/games/<game>/gamecard.jpg`), requested with GET
because the media CDN answers 403 to HEAD. A map's `preview.jpg` is the map hero
image, not a game cover, so it is only a last-resort fallback. Resolved URLs are
cached in `out/viewer/thumbnails-v2.json`; the v1 cache held map previews and is
never reused.

`sizeBytes` is measured when a map is ready (the four `out/` directories are
walked and summed) and estimated otherwise as `1.5 MB + locations × 75 KB`. The
estimate is calibrated against Hallownest (979 locations → 74.9 MB measured) and
is flagged `sizeEstimated`, which is what puts the `~` in the UI.

### API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/catalog` | Returns catalog.json |
| GET | `/api/status` | Returns status of all maps |
| POST | `/api/maps/:game/:slug/add` | Spawn measure → mirror → data → pins → build |
| POST | `/api/maps/:game/:slug/remove` | Delete `out/` data for map |
| POST | `/api/maps/:game/:slug/readd` | Remove then add |
| POST | `/api/maps/:game/:slug/cancel` | Kill the running step for that map |
| POST | `/api/games/:game/download-all` | Queue every not-ready map of a game |
| POST | `/api/games/:game/cancel` | Cancel the game job and its in-flight map |
| GET | `/api/logs/:key` | SSE stream for live progress |

### Hub UI Features

- **Game grid**: cover art + name, every map listed beneath it
- ****: debounced (150 ms), filters games and maps
- **Per-map row**: status badge, size, hairline progress bar, action buttons
- **Per-game action**: Download all / Cancel, for games with more than one map
- **Live updates**: a 1 s `/api/status` poll while any job is active, which also
  re-syncs on page load so a reload mid-download still shows progress and Cancel
- **Log console**: collapsible, auto-scroll, SSE streaming per job key
- **State persistence**: localStorage (log visibility)

### Apple Design Applied

- Dark mode only, system color scheme
- Translucent panels: `backdrop-filter: blur(20px) saturate(180%)`
- Critically damped springs (damping 1.0) for transitions
- 1:1 pointer-down feedback (scale 0.97)
- Reduced motion: cross-fades via `@media (prefers-reduced-motion)`