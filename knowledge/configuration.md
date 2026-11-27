# Configuration reference

Every constant, command and file in the project.

---

## Commands

Map keys look like `hollow-knight/hallownest` (`<game>/<slug>`) and name an entry in
`src/lib/maps.mjs`. Every script below accepts one or more keys; with no key it falls back to
`DEFAULT_MAP` (or does all maps, for `src/pipeline/mirror.mjs`). The argument-free tools are
`src/pipeline/list-maps.mjs` and `src/pipeline/build-catalog.mjs`; `src/pipeline/measure.mjs` takes a page URL.

### Pipeline

| Command | What it does |
|---|---|
| `node src/pipeline/mirror.mjs` | Download the tile pyramid of **every registered map**. Resumable — existing files are skipped. ~9 min for Hallownest at concurrency 16. |
| `node src/pipeline/mirror.mjs <key>...` | One or more specific maps, e.g. `node src/pipeline/mirror.mjs hollow-knight/hallownest`. |
| `node src/pipeline/mirror.mjs --verify [key...]` | Compare disk against the plan. No network. **Exits non-zero on any mismatch.** |
| `node src/pipeline/fetch-data.mjs [map-key]` | Re-pull the map API + page data into `out/data/<game>/<slug>/`, plus the pin sprite pair: tier 1 fetches the legacy media assets via the page's marker base (legacy URL or the marker_sprite_url field, redirect-followed); when that comes up short, tier 2 builds the 1x pair from the site's icon-set manifest + atlas (sharp downscale + frame conversion). Failures warn into errors.log — pins then render as dots until a re-fetch. Requires network. Default: `DEFAULT_MAP`. |
| `node src/pipeline/fetch-data.mjs [map-key] --page saved.html --api saved.json` | Same, but reads browser-saved files instead of the network (WAF fallback, below). |
| `node src/pipeline/build-viewer-data.mjs [map-key]` | Regenerate that map's `overlay.{json,js}` in `out/viewer/maps/<game>/<slug>/`, then refresh `maps-index.json` and `catalog.json` so the hub sees the new status immediately. Default: `DEFAULT_MAP`. |
| `node src/pipeline/fetch-pin-images.mjs [map-key]` | Mirror the pin images the overlay references into `out/media/<game>/<slug>/` and rewrite `p.img` to the local path. |
| `node src/pipeline/optimize-images.mjs [--dry-run] [--keep] [map-key...]` | Re-encode every png/jpg pin under `out/media/**` to `<id>.webp` at quality 80 (sharp, the one sanctioned dependency). Round-trip-verified, written atomically, replaces the original only when strictly smaller; re-runs never re-encode an existing `.webp`. The hub's add pipeline runs it automatically after fetch-pin-images (commit `caa8639`). |
| `node src/pipeline/build-catalog.mjs` | Rebuild `out/viewer/catalog.json`: game covers, per-map `sizeBytes`/`sizeEstimated` and ready status. |
| `node src/pipeline/regenerate-registry.mjs [--dry-run]` | Rebuild `src/lib/maps.generated.json` offline (see [the generated overlay registry](#the-generated-overlay-registry)): one registry entry per manifest+payload pair (`out/manifests/<game>/<slug>.json` + `out/viewer/maps/<game>/<slug>/overlay.json`), never a hand-written `MAPS` key; a pair whose rect or tileSets disagree — or that is missing a required field — is `SKIP`ped with its reason, never guessed. Zero network: a fetch-kill is armed first, so a clean exit is the proof. `--dry-run` prints what would be written and writes nothing. |
| `node src/pipeline/measure.mjs <page-url> [--json <path>]` | Ring-expansion measurement of a live map. Without `--json` it prints the registry entry; with it, the entry is written to `<path>` for the server to read. |
| `node src/pipeline/download-all.mjs [--media] [--dry-run] [--limit N] [--only SUBSTR] [--force] [--retry-failed] [--cooldown-ms N]` | **VPS-only.** Download every catalog map, one at a time, small-first: per map measure-if-unregistered (registers atomically, the hub's own pattern) → mirror → fetch-data → [`fetch-pin-images` → `optimize-images` in `--media` mode] → build-viewer-data. Resumable via `out/.state/download-all-state.json` (atomic after every map, done-state per mode); single-run lock; SIGINT saves and exits. Pacing: one map at a time + 15 s inter-map cooldown; 5 consecutive failures pause 15 min, 12 abort; a WAF `HTTP 701` pauses 30 min and the third aborts; measure `REFUSED:` outcomes land in the skipped list (they need a human, never auto-retried). Refuses to start with any proxy in sight (settings or shell env) and `--media` fails fast without sharp. |
| `node src/server/serve.mjs` | Static server for `out/` plus the hub API on port 8899. Override with `PORT=xxxx`. `/` serves `hub.html`. Static responses carry a strong ETag (If-None-Match → 304, so revisits of a 2.3 MB overlay payload transfer nothing) and gzip for text types when accepted (Hyrule overlay.js 2.38 MB → 610 KB, measured 2026-11-16); `tiles/` and `media/` get `public, max-age=3600` (bounded freshness — a re-download can change bytes at the same URL), everything else stays `no-cache`. `/api/storage` is TTL-cached (`createStorageCache`, 60 s) and invalidated whenever a map operation finishes — the uncached walk is 11–16 s. |

Every `src/pipeline/mirror.mjs` run ends with a disk verification and writes a manifest to
`out/manifests/<game>/<slug>.json` — so even a download run tells you exactly what is
missing, and `--verify` is just that check without the network.

### When the main site answers 701

Observed 2026-10: for at least a day the main site returned **HTTP 701 to every
non-browser client** — Node fetch and plain `curl`, with any headers — while
`tiles.mapgenie.io` and `media.mapgenie.io` kept answering 200. `src/pipeline/fetch-data.mjs` detects
the 701 and tells you what to do: open the two URLs in a real browser, save them, and
re-run with `--page` (the page, saved as "Webpage, HTML only") and `--api` (the API
response, saved as `.json`):

- page: the map's `pageUrl` (e.g. `https://mapgenie.io/hollow-knight/maps/hallownest`)
- api: `https://mapgenie.io/api/v1/maps/<id>/data`

The block lifted on its own the next day.

Since 2026-11-05 the page/API fetches carry a bounded 701 retry
(`fetchPageWithRetry` in `src/lib/http.mjs`: 3 attempts, waits 20s/40s,
call sites measure / fetch-data / sweep pageTileSets / sweep mapDetail) — the
flakiness is measured, not permanent: the same client passed 21:24 and was
refused at 22:00 the same evening. The browser fallback above stays the
answer for windows longer than the retry budget. For the broader blocking
posture — what else was considered and what would trigger it — see
[upstream-posture.md](upstream-posture.md).

Since 2026-11-05 the page/API fetches carry a bounded retry first:
`fetchPageWithRetry` (`src/lib/http.mjs:47`) wraps `fetchWithRetry` in a
701-only loop — 3 attempts, waits 20s then 40s (~60s budget) — and returns the
final response whatever it is, so each caller's own 701 handling (the
browser-save hint, measure's exit 1) is unchanged. The call sites are the page
and API fetches only: `measure` (`src/pipeline/measure.mjs:46`),
`fetch-data`'s API and page fetches (`src/pipeline/fetch-data.mjs:46,101`), and
`sweep`'s `pageTileSets` (`src/lib/sweep.mjs:458`). The tile and media CDNs
never see the loop — a 403 there is definitive absence. The browser fallback
stays the answer when the refusal outlasts the ~60s budget.

### Measuring a new map

How a map earns its registry entry. Both tools talk to `mapgenie.io`, neither takes a
map key, and both print the browser-save hint and exit 1 on a 701 (see
[above](#when-the-main-site-answers-701)).

| Command | What it does |
|---|---|
| `node src/pipeline/list-maps.mjs` | Fetch `https://mapgenie.io/sitemap.xml` and print one line per game with its map slugs. Ends `779 maps across 263 games` (measured 2026-10). The "what actually exists" check. |
| `node src/pipeline/measure.mjs <page-url>` | Measure one map exhaustively — ring expansion per tile set at max zoom, **intersection** of the per-set rects, refusal on interior 403 holes, md5 content census (first tile set) for `zUsable` — and print a ready-to-paste registry entry. Never edits `src/lib/maps.mjs`; the paste is a human act. |

Re-measuring a registered map is cross-checked against its entry: agreement prints
`matches registry entry 'hollow-knight/hallownest' (rect and zUsable unchanged).`; drift
prints `UPSTREAM DRIFT: registry facts no longer match the live 403 boundary` (plus the
registry-vs-live numbers) and exits 1. On a match — or a brand-new map — the run ends
with the block the human pastes (Hallownest's values):

```
registry entry (paste into MAPS in src/lib/maps.mjs):
  'hollow-knight/hallownest': {
    id: 725,
    game: 'hollow-knight',
    slug: 'hallownest',
    title: 'Hallownest',
    pageUrl: 'https://mapgenie.io/hollow-knight/maps/hallownest',
    tilePath: 'hollow-knight/hallownest',
    tileSets: ['titles-v1', 'clean-v1'],
    zoomMin: 8,
    zoomMax: 14,
    zUsable: 12,
    rect: { minX: 8128, maxX: 8191, minY: 8131, maxY: 8189 },
  },

expected tiles: 3776 per set
```

### Diagnostics

These are **investigation scripts**, not part of the download path. They exist because
each one answered a specific question that was blocking a decision.

| Command | Question it answers |
|---|---|
| `node debug-extent.mjs` | Where is the real tile boundary? (Ring expansion → the correct rect.) |
| `node assemble-check.mjs [z]` | Is the mirrored data contiguous? Renders an ASCII map, no viewer. |
| `node audit-blank-classifier.mjs` | Are "void" tiles really void, or real imagery misclassified by size? |
| `node window-truth.mjs [w] [h]` | What does the viewer's window actually contain? (Transcribes its math.) |
| `node replicate-viewer.mjs` | Same, across zooms, as ASCII. |
| `node confirm-live-blanks.mjs` | Are our blanks blank on the *live* CDN too, or did we fail to download them? |
| `node probe-lowzoom.mjs` | Is there real imagery *outside* our rect at z10–z13? |
| `node check-access.mjs` | Distinguishes access-denied from tile-absent (403 semantics). |
| `node check-layer-conflict.mjs` | Do the two tile layers have conflicting void footprints? |
| `node explain-gap.mjs` | Why does the map look sparse? (Blob-vs-rect arithmetic.) |

Mini-tests kept from the exploration phase: `mini1-classify.mjs`, `mini2-rect.mjs`,
`mini3-zoom.mjs`, `mini4-verify.mjs`.

---

## Settings file (`settings.json`, BACKLOG 2d)

`settings.json` at the repo root (gitignored) holds the downloader proxy:
`{ "proxy": "http://host:port" }`. It is the single source of truth for the
environment of every spawned pipeline step — it wins over the shell's
`HTTP_PROXY`/`HTTPS_PROXY`, `NO_PROXY` is always `localhost,127.0.0.1`, and an
unset proxy strips the shell's proxy vars so children go genuinely direct.
Save (the drawer's Proxy section, `POST /api/settings`) validates through a
real fetch to the tiles CDN before writing; serve re-reads the file on every
spawn, so changes apply without a restart. This is the one place a real proxy
address is allowed to live on disk.

## `src/lib/maps.mjs` — the map registry

One hand-written entry per offline map. This file is the only way a map enters the
archive — there is no runtime discovery, and each entry's extent was measured
exhaustively against the live site (ring expansion; a sampled probe once shipped a map
that was 87% wrong). The key is also the on-disk namespace under `out/`.

`DEFAULT_MAP = 'hollow-knight/hallownest'`. `getMap(key?)` returns the entry (throwing on
an unknown key); `allMaps()` returns every entry.

### The generated overlay registry

`src/lib/maps.mjs` also merges `src/lib/maps.generated.json` over the hand-written `MAPS` at
import time. That file is **machine state**, not source: `src/server/serve.mjs` writes it when a
map added from the hub is measured (`src/pipeline/measure.mjs <page-url> --json <path>`), so a map
enters the archive without a source edit. It is gitignored; deleting it simply forgets
the hub-added maps (their `out/` data is untouched). Hand-written entries win nothing
and lose nothing — the merge is `Object.assign(MAPS, generated)`, so a generated key
that collides with a hand-written one would win. Keys are unique in practice.

### Registry fields

| Field | Hallownest value | Meaning |
|---|---|---|
| `id` | 725 | The site's numeric map id — used in the data API URL |
| `game` / `slug` | `hollow-knight` / `hallownest` | The key's two halves; also the path namespace |
| `title` | `Hallownest` | Human-readable name |
| `pageUrl` | `https://mapgenie.io/hollow-knight/maps/hallownest` | Live page — scraped for `window.mapData`, hit by mirror's post-mirror site check |
| `tilePath` | `hollow-knight/hallownest` | CDN path fragment (see [tile URL template](#tile-url-template)) |
| `tileSets` | `['titles-v1', 'clean-v1']` | Tile layers to mirror, bottom first |
| `zoomMin` / `zoomMax` | 8 / 14 | Pyramid bounds |
| `zUsable` | 12 | Lowest zoom whose real content fills a viewport — see [viewer.md](viewer.md) |
| `rect` | `{ minX: 8128, maxX: 8191, minY: 8131, maxY: 8189 }` | True tile extent at zoomMax; lower zooms are it right-shifted |

### Path helpers

Every script takes its paths from these helpers — no script invents its own.

| Helper | Path |
|---|---|
| `dataDir(m)` | `out/data/<game>/<slug>/` |
| `overlayDir(m)` | `out/viewer/maps/<game>/<slug>/` |
| `mediaDir(m)` | `out/media/<game>/<slug>/` — defined, nothing writes there yet |
| `manifestPath(m)` | `out/manifests/<game>/<slug>.json` |

---

## `src/lib/config.mjs` — network constants

Everything per-map lives in the registry; this file is only the plumbing every map
shares.

```js
TILES_CDN   = 'https://tiles.mapgenie.io/games/'
MEDIA_CDN   = 'https://media.mapgenie.io/'
CONCURRENCY = 16
RETRIES     = 3
```

### Headers

```js
HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://mapgenie.io/',
}
```

Required. The site 403s plain `curl`/`wget` with `IFW-U01` (Fastly WAF). Adding a
browser UA + Referer turns that into `200`. (A 701 is different — see
[Commands](#when-the-main-site-answers-701): headers don't help there.)

---

## Tile URL template

```
https://tiles.mapgenie.io/games/<tilePath>/<set>/<z>/<segA>/<segB>.jpg
# e.g. .../games/hollow-knight/hallownest/clean-v1/14/8153/8160.jpg   (axis yx)
# e.g. .../games/assassins-creed-freedom-cry/caribbean-sea/default-v1/15/16300/16320.jpg (axis xy)
```

**The segment order is PER MAP — not standard XYZ either way.** Most maps key
`{z}/{y}/{x}` (registry `axis: 'yx'`, the implicit default), but some — measured:
caribbean-sea — key `{z}/{x}/{y}` (`axis: 'xy'`). The order comes from the
site's own URL template (`src/pipeline/measure.mjs` reads and prints it) and is carried by
the registry's `axis` field; tile coords are never computed from lat/lng. A
mirror built with the wrong axis is the whole map transposed
([bugs-and-fixes.md](bugs-and-fixes.md)).

### The plan (Hallownest)

`buildPlan(map)` derives every tile from the registry entry alone: `tileSets` ×
`zoomMin..zoomMax` × the rect right-shifted per zoom.

| zoom | x range | y range | tiles/layer |
|------|---------|---------|-------------|
| z8   | 127     | 127     | 1 |
| z9   | 254–255 | 254–255 | 4 |
| z10  | 508–511 | 508–511 | 16 |
| z11  | 1016–1023 | 1016–1023 | 64 |
| z12  | 2032–2047 | 2032–2047 | 256 |
| z13  | 4064–4095 | 4065–4094 | 960 |
| z14  | 8128–8191 | 8131–8189 | 3,776 |

**5,077 per layer × 2 layers = 10,154 tiles.**

### The extent

```js
rect = { minX: 8128, maxX: 8191, minY: 8131, maxY: 8189 }   // registry entry, at zoomMax
```

Established by **ring expansion** (`debug-extent.mjs`): rings at distance 1–6 contained
real tiles, ring 7 was entirely 403. Lower zooms are this rect right-shifted by
`zoomMax - z`.

> The earlier value `x8144..8172 y8152..8168` came from a step-4 sparse probe and
> captured only 493 of 3,776 tiles (13%). See
> [bugs-and-fixes.md](bugs-and-fixes.md#1-the-tile-extent-was-87-wrong).

---

## Viewer constants (`out/viewer/index.html`)

Hard-coded in the viewer for now — the payload carries `zoomMin`/`zoomMax`/`zUsable`,
but the viewer doesn't read them yet (see [viewer.md](viewer.md#the-overlay-payload)).

| Constant | Value | Note |
|----------|-------|------|
| `TILE` | 256 | Standard raster tile size |
| `Z_MAX` | 14 | Canonical zoom — all coordinates are z14 units |
| `Z_MIN` | 8 | Pyramid/LOD clamp — the lowest zoom `draw()` will request |
| `Z_USABLE` | 12 | **Fit-zoom floor** — a separate constant, see below |
| `VOID_BYTES` | 2401 bytes | Void padding signature (sync XHR `HEAD`, see viewer's `draw()`) |

### `Z_MIN` (8) vs `Z_USABLE` (12) — two different constants

Easy to conflate, and my first draft of this file did exactly that.

- **`Z_MIN = 8`** — matches the pyramid's lowest zoom. Used to clamp the LOD zoom in
  `draw()` and as the outer bound in `fitZoom()`.
- **`Z_USABLE = 12`** — the *usable* floor. `minZoomFor(W_, H_)` returns it
  unconditionally; its parameters are unused.

`Z_USABLE` exists because **z8–z11 are unusable in practice**. The rect is a bounding box
full of void padding, so at low zoom the map renders as a small island. Measured content
extent at 1264×625:

| zoom | content px | % of viewport |
|------|-----------|---------------|
| z11  | 256×256   | 4% |
| z12  | fills      | — |
| z13  | fills      | — |
| z14  | fills      | — |

So the viewer can *hold* z8, but Fit and every zoom-decrease path clamp at z12. **z12 is
the practical minimum; z14 is the only zoom with full window coverage** (see
[viewer.md](viewer.md#coverage-by-zoom)).

---

## Data locations

All paths come from the registry's [path helpers](#path-helpers); `<game>/<slug>` is the
map key.

| Path | Contents | Tracked? |
|------|----------|----------|
| `out/tiles/<tilePath>/<set>/<z>/<y>/<x>.jpg` | 10,154 JPEGs per map, CDN path layout | ignored |
| `out/data/<game>/<slug>/map-data.json` | raw API response (43 regions total) | ignored |
| `out/data/<game>/<slug>/regions.json` | 18 root legend regions | ignored |
| `out/data/<game>/<slug>/pins.json` | 979 pins | ignored |
| `out/data/<game>/<slug>/page-map-data.json` | `window.mapData` scraped from the page (groups/categories/icons the API omits) | ignored |
| `out/data/<game>/<slug>/markers.json` / `.png` | map marker sprite (40,535 bytes) | ignored |
| `out/manifests/<game>/<slug>.json` | mirror manifest: expected / present / missing | ignored |
| `out/media/<game>/<slug>/` | reserved by `mediaDir()`; unused today | ignored |
| `out/viewer/maps/<game>/<slug>/overlay.{json,js}` | per-map viewer payload | regenerable, not ignored |
| `out/viewer/index.html` | the viewer (multi-map, hash-routed) | **tracked** |
| `out/viewer/hub.html` | the management UI | **tracked** |
| `out/viewer/catalog.json` | generated game/map catalog with covers and sizes | **tracked** (regenerated) |
| `out/viewer/maps-index.json` | map-switcher index | **tracked** (regenerated) |
| `out/viewer/thumbnails-v2.json` | cover-URL cache (6 h TTL) | ignored |
| `src/lib/maps.generated.json` | registry entries written by the hub's Add action | ignored |

`.gitignore` uses `out/*` with `!out/viewer/` — tiles are regenerable, the viewer is
hand-written source and must be tracked. (The per-map payload directories under
`out/viewer/maps/` therefore fall inside the not-ignored subtree too, though
`src/pipeline/build-viewer-data.mjs` regenerates them.)

Leftovers from the pre-registry single-map layout — the flat `out/data/*.json` files and
`out/manifest.json` — are no longer written by anything; safe to delete.

---

## Overlay data shape

`src/pipeline/build-viewer-data.mjs` writes the payload per map to
`out/viewer/maps/<game>/<slug>/overlay.json` (and the same data as `overlay.js`, a global
assignment). There is no legacy copy at `out/viewer/` any more — Phase 4 removed it and
the viewer loads per-map payloads only. Field semantics and what the viewer actually reads are in
[viewer.md](viewer.md#the-overlay-payload).

```jsonc
{
  "key": "hollow-knight/hallownest", "game": "hollow-knight",
  "slug": "hallownest", "title": "Hallownest",
  "base": "../tiles/hollow-knight/hallownest/",      // tile prefix, relative to index.html
  "markers": { "json": "../data/hollow-knight/hallownest/markers.json",
               "png":  "../data/hollow-knight/hallownest/markers.png" },
  "zoomMin": 8, "zoomMax": 14, "zUsable": 12,
  "rect": { "minX": 8128, "maxX": 8191, "minY": 8131, "maxY": 8189 },
  "tileSets": ["titles-v1", "clean-v1"],
  "layers": [ { "key": "titles-v1", "label": "Titles" },
              { "key": "clean-v1",  "label": "Clean" } ],
  "groups": [ { "id": 2020, "title": "Points of Interest", "color": "597698",
                "categories": [ { "id": 11852, "title": "Lifeblood Cocoon",
                                  "icon": "lifeblood_cocoon", "color": null } ] } ],
  "legend": [ { "id": 3220, "title": "Ancient Basin", "subtitle": null,
                "rings": [ [ {"x":…, "y":…}, … ] ],   // polygon outlines
                "center": { "x": 8162.55, "y": 8165.28 } } ],
  "points": [ { "x": 8154.46, "y": 8153.51,   // zoomMax tile units (computed)
                "id": 428546, "title": "Lifeblood Cocoon", "desc": null,
                "lat": 0.8457, "lng": -0.8249,        // original API values
                "region": 3232, "cat": 11852, "img": "https://…" } ]
}
```

`layers[].label` is the display name from the page's `mapConfig.tile_sets`, falling back
to the raw key. `groups` comes from `page-map-data.json` — the API response omits it.

`x`/`y` are **pre-computed tile units at `zoomMax`** (z14 for Hallownest). `lat`/`lng`
are the raw API values, retained for reference. Regions are drawn as outlines, not fills,
to match the site's look.

Counts: **18** legend regions, **979** points, **638** with descriptions, **191** with
images. Re-verified against a live re-fetch on 2026-10-08 — identical.
