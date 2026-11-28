# Feature map — mapgenie-offline

The app's user-facing behaviors, one row per feature: entry path, the
observable that proves it works (the done criterion), and when it was last
verified end to end. A behavior not in this map is not verified; update the
map with the feature. Run the automated P0 subset with
`node --test test/hub-features.test.mjs` (boots a throwaway server on :8915
against the real archive, read-only, seconds); the deeper mutating passes are
procedures in `.zcode/skills/verify/SKILL.md`.

Legend: ✅ verified end to end (date + how) · ⚙️ covered by the automated P0
harness · 🔬 manual-only (browser/keyboard, no automated check).

## Hub — `http://localhost:8899/` (serves viewer/hub.html)

| Feature | Entry / handle | Done criterion | Verified |
|---|---|---|---|
| Hub page loads | GET `/` | 200, text/html, ETag present; re-request with If-None-Match → 304 | ⚙️ 2026-11-17 |
| Tracked viewer pages | `out/viewer/hub.html` + `index.html` | HTTP serves the tracked source (serve.mjs preference — a stale archive copy is never served); ctl start deploys the pages into the archive for file:// opens; harness drift guard fails loudly on divergence | ⚙️ 2026-11-22 |
| Game tabs filter | `#tabDownloaded` click | Downloaded tab shows only ready maps' cards; zero-ready games render no card | ✅ 2026-11-16 (IAB screenshots) |
| Card content | game card | Cover image, per-map size (exact or absent), Ready/no-media badges, verify stamp ("N d ago") | ✅ 2026-11-16 |
| Game progress bar | card bar under title | `sum(per-map progress) / game.maps.length` — counts the game's WHOLE map list, incl. maps the Downloaded tab hides (5/8 → 62%) | ✅ 2026-11-18 (user report → logic audit) |
| Map filter box | `textbox "Filter games or maps"` | Typing narrows cards to matching keys/titles | ✅ 2026-11-16 |
| Catalog sorts | `combobox "Sort games"` by the tabs | Four sorts — the mapgenie site's own dropdown: **Featured** (default; the catalog's stored order IS featured-ascending, no client sort), **Latest** (newest-discovered first, release-date tie-break — after an online update new games sit at the top), **A–Z**, **Series** (the site's seriesGroups order + a dim series badge on cards). Choice persists across reloads | ✅ 2026-11-22 (IAB drive: rendered order matched the computed expectation exactly for all four; persistence; series badges visible) |
| Catalog sort data | build-catalog + lib/catalog.mjs | Every game carries featuredOrder (dense site rank from the homepage — the API's game.order disagrees 277/277), releaseDate (epoch-identical to the site's spans), discoveredAt (preserved across rebuilds, stamped only on first sight), series {id,title,rank,pos}; stored order = featured asc | ⚙️ 2026-11-22 (harness pins the real archive; unit tests 5/5 for the parsers/comparators) |
| Card View link | `link "View"` | Navigates to `/viewer/index.html#map=<game>/<slug>`; viewer loads that map | ✅ 2026-11-16 |
| Card Verify | `button "Verify"` | Job runs mirror --verify; VERIFY-SUMMARY + VERIFY-EXTENT lines land in the job log | ✅ 2026-11-16 |
| Card Re-download | `button "Re-download"` | remove(keepMedia) + full add; media kept | ✅ 2026-11-17 (hyrule readd) |
| Card Remove | `button "Remove"` | Confirmation dialog first (names the key + measured bytes; declining fires no request, accepting runs the remove job); tiles/media/data dirs deleted, verify record dropped, catalog refresh | ✅ 2026-11-22 (confirm gates; job path 2026-11-16) |
| Destructive confirms | Remove / Del images / Diagnostics "Clear log" | Each destructive action opens a confirm naming its target; declining fires no request, accepting fires exactly the mapped endpoint (remove / removemedia / DELETE /api/errors) | ✅ 2026-11-22 (IAB drive, confirm+fetch interception) |
| Log console multiplex | Activity console | Every watched key keeps its own SSE stream (bounded LRU, 6); lines append with a dim key prefix; switching attention to another map never clears history | ✅ 2026-11-22 (IAB drive: two live verify jobs, 11 + 5 lines coexist with VERIFY-SUMMARYs) |
| Card expansion persists | "Show N more" toggle | Expanded/collapsed game cards survive every re-render — filter typing, tab switch, job completion + post-idle catalog rebuild (session-only; a fresh page starts collapsed) | ✅ 2026-11-22 (IAB drive: expansion survived a finished verify's re-render; collapse survived two filter re-renders) |
| Live progress line | active map rows | While a job runs, the row shows `<pct>% · <stage>` as visible text (the same status fields the hairline bar and badge title carry); hidden when idle | ✅ 2026-11-22 (IAB drive: "0% · verifying tiles on disk" during a live verify; hidden once ready; matches /api/status) |
| Pin-images opt visible at the button | header checkbox ↔ Download buttons | With the opt on, row buttons read "Download + images" and game buttons "Download all + images" (relabelled live on toggle, persisted across reload); off restores plain labels | ✅ 2026-11-22 (IAB drive: toggle → relabel → reload → persisted label → restored off) |
| Dialog keyboard + focus | Maintenance drawer, folder picker | Open moves focus inside (Close button / path field); Escape dismisses topmost layer only (picker above drawer); close restores focus to the opener (gear / Browse) | ✅ 2026-11-22 (IAB drive: focus landing + two-Escape layered dismissal measured) |
| Log stream survives a hub restart | Activity console SSE | A dropped connection announces itself once ("stream lost, waiting to reconnect…"), EventSource auto-reconnects, and "stream reconnected" lands with fresh lines on the SAME page — no reload | ✅ 2026-11-22 (IAB drive: killed + restarted the throwaway hub mid-stream, second verify streamed without reload) |
| Get images | `button "Get images"` | fetch-pin-images + optimize-images for that map | 🔬 (media opt-in flow, not exercised this cycle) |
| Quick settings drawer | `button "Maintenance"` (gear) | Drawer opens with ONLY the quick items — proxy status line + Change link, parallel maps, the log toggle, storage — focus lands inside, Escape closes; moved sections are verifiably absent (harness pins the split) | ✅ 2026-11-22 (IAB drive + harness DOM assertions) |
| Settings page | `settings.html` (linked from the drawer; deep links #proxy #archive …) | Proxy full flow (save-with-real-validation fails loudly on a dead endpoint, clear works), archive location + Browse dirpicker + Move gate (confirm declined fires nothing), catalog jobs + progress, covers refresh, verify-all/per-game, diagnostics list + clear-with-confirm; ← Hub returns | ✅ 2026-11-22 (IAB drive: invalid-proxy save, picker nav + Escape, rebuild 272 games, PBZ verify ran to completion, declined clear/move) |
| Catalog rebuild (offline) | settings page button | Job completes; counts + SOURCES ages land in the state line; zero network | ✅ 2026-11-22 (from the settings page) |
| Diagnostics | settings page section | Lists out/.state/errors.log entries; Refresh works; Clear log confirms first | ✅ 2026-11-22 (list + declined-clear drive; job path 2026-11-16) |
| Storage section | settings page `#storage` (the drawer keeps a one-line total + link) | Summary header (grand total + per-category), per-map diagrams largest-first with full-width bars scaled to the largest, GB-aware formatting, exact bytes on hover; refreshes on job completions; second load is instant (TTL cache) | ✅ 2026-11-22 (IAB drive + screenshot: sorted rows, summary matches /api/storage, GB fix, sub-KB WebP guard) |
| Hub root redirect | GET `/` | 302 → /viewer/hub.html — the browser URL carries /viewer/ so every relative page link resolves (serving content at '/' made settings.html links 404; caught in-drive) | ⚙️ 2026-11-22 |
| Verify all ready | settings page Verify section | Sequential per-map verify jobs; per-game buttons disable while busy | ✅ 2026-11-22 (per-game from the page ran to completion; all-ready path 🔬) |
| Archive move | settings page Browse + Move & switch | Copy → verify → settings commit → restart → source delete; the confirm gate verified (declined fires nothing) | ✅ 2026-11-22 (gate) / 2026-11-08 (full move, commit 88c3121 era) |

## Viewer — `/viewer/index.html#map=<game>/<slug>`

| Feature | Entry / handle | Done criterion | Verified |
|---|---|---|---|
| Map loads via hash | URL hash `#map=<key>` | Canvas renders tiles, status "N tiles · zZ · K absent", title updates | ✅ 2026-11-16/18 |
| Zero-absent guarantee | status line | absent counts only tiles the viewport requested beyond the rect; in-rect tiles all present (verify enforces) | ✅ 2026-11-18 |
| Layer toggles | checkboxes Default/Region legend/Pins | Toggling re-renders without that layer | ✅ 2026-11-16 |
| Category sidebar | CATEGORIES list + counts | Counts sum to the pin total; Show all/Hide all cull/restore pins | ✅ 2026-11-16 |
| Pin search | `searchbox "Search pins…"` | Debounced results; each hit carries its category as dim context; ↑/↓ move the highlight, Enter opens the highlighted (or first) hit, Escape closes; click still centres + opens | ✅ 2026-11-22 (IAB drive: 40 hits with context, arrow-nav highlight, Enter opened the highlighted pin, panel + centre confirmed) |
| Pin popup | click pin | Title, description with wiki links, local pin image when present, close button, Escape closes (lightbox-first: with the lightbox open an Escape closes only it, the panel stays) | ✅ 2026-11-22 (IAB drive: panel Escape; lightbox → panel two-press layering) |
| Pin sprites | markers.json/png from ../data/ | Icon sprites render (not dot fallback) — requires the pair to exist and serve 200. Transient site windows can fail the pair (errors.log warn); a fetch-data re-run restores it | ✅ 2026-11-20 (recurrence caught durably, 4 PBZ maps restored) |
| Zoom/pan | −/+/Fit buttons, wheel, drag | LOD clamp at zoomMax, UI zoom to zoomUiMax (overzoom), status coords update | ✅ 2026-11-16 |
| Region legend | REGIONS list | Each row: the NAME centres the map on the region (no side effects), the hide/show toggle culls/restores its outline with aria-pressed state; the old click-twice-to-hide quirk is gone | ✅ 2026-11-22 (IAB drive: name-click centred at z13 without hiding; toggle round-trip + screenshot of culled outlines) |

## REST API + serving

| Feature | Entry / handle | Done criterion | Verified |
|---|---|---|---|
| Catalog endpoint | GET /api/catalog | Coherent JSON: every ready map has manifest + payload on disk; games/maps counts match | ⚙️ 2026-11-16 |
| Status endpoint | GET /api/status | In-memory job rows; empty after a fresh boot | ⚙️ 2026-11-17 |
| Verify records | GET /api/verify | {records} keyed by map, {ok, checkedAt, expected, present, missing, sizeMismatch} | ⚙️ 2026-11-16 |
| Storage endpoint | GET /api/storage | Exact bytes per ready map; TTL-cached (2nd call identical + fast) | ⚙️ 2026-11-17 |
| Errors endpoint | GET /api/errors | {errors:[…]} JSONL read-back, level warn/error | ⚙️ 2026-11-16 |
| Static ETag/304 | GET any static + If-None-Match | Strong ETag; 304 without body | ⚙️ 2026-11-17 |
| Static gzip | GET text + Accept-Encoding: gzip | Content-Encoding: gzip; 2.38 MB → 610 KB on the real Hyrule payload | ⚙️ 2026-11-17 |
| Tiered caching | GET tiles/media vs text | tiles/media `public, max-age=3600`; text `no-cache` | ⚙️ 2026-11-17 |
| Path traversal | GET /../settings.json, /..%2f… | 403/404, never the file | ⚙️ 2026-11-16 |
| SSE job logs | GET /api/logs/<key> | `: connected` + data lines while a job runs | ✅ 2026-11-16 |
| Map add (full pipeline) | POST /api/maps/<key>/add | measure (clamp + pin-driven extent) → mirror → fetch-data → build-viewer-data → ready; catalog refresh | ✅ 2026-11-16 (crimson-forest) |
| Auto-extension | add with pins outside rect | extend-rect → mirror delta → payload rebuild; ready with pinsOutside=0 | ✅ 2026-11-18 (8 pre-fix maps remediated archive-wide: pinsOutside 142+692+692… → all 0) |
| Degradation durability | errors.log | markers-skip / 0-pins / vacuous-extent / extend-refusal land in errors.log | ⚙️ 2026-11-17 |

## Pipeline (CLI, same steps the hub spawns)

| Feature | Entry / handle | Done criterion | Verified |
|---|---|---|---|
| measure + top-rung clamp | measure.mjs <url> | Holed top rung + solid parent → clamps, logs the pattern; registry written | ✅ 2026-11-16 (crimson-forest) |
| measure pin-driven extent | measure.mjs <url> | Pins beyond the walked boundary expand the rect (≤160 tiles/side cap) | ⚙️ 2026-11-17 (unit-pinned; live wiring pending a fresh map) |
| mirror verify | mirror.mjs --verify <key> | expected=present, missing=0 on a complete map; VERIFY-EXTENT honest | ✅ 2026-11-18 (hyrule 189,577) |
| extend-rect --pad | extend-rect.mjs <key> --pad=N | Edge walks accept only fully-served edges; registry write on acceptance | ✅ 2026-11-17 (hyrule --pad=40) |
| fetch-data markers | fetch-data.mjs <key> | markers.json/png via legacy URL or the marker_sprite_url field (direct media base) | ✅ 2026-11-17 |
| download-all | download-all.mjs [--media/--dry-run/--pad…] | Lean + media preflights, target ordering, breaker semantics | ✅ 2026-11-16 (dry-run + single-map smoke) |
| TUI | hub-tui.mjs [--once] | Frame: pid/uptime/counts/rows; arrow traversal follows rendered order; q quits | ✅ 2026-11-09 (agent-desktop keyboard E2E) |
| Relocation | settings.json dataDir | Every path follows the archive root; bare CLI + tests honor it | ✅ 2026-11-09 |

## Not covered by design

- file:// viewer boot (browser tooling cannot drive file: URLs; the payload
  dual-write exists for it and the overlay.js fallback is the same JSON)
- measure-all sweep (VPS-only by policy; resumability is the same mirror code)
- covers refresh + online catalog update (minutes-long CDN sweeps; the offline
  rebuild exercises the same drawer→job→SSE path)
- Archive move on demand (destructive full-archive copy; verified 2026-11-08)

## Standalone viewer + bundle (gta6 engine)

| Feature | Entry / handle | Done criterion | Verified |
|---|---|---|---|
| Bundle boots into its own game | `viewer/index.html` (file:// or HTTP) | Rewritten DEFAULT_MAP + fallback label; payload loads via overlay.js; tiles + pins render | ✅ 2026-11-28 (headless file:// screenshots ×4 builds) |
| Day/Night single toggle | layer checkbox "Night map" | One checkbox (not two stacked layers); unchecked=Day, checked=Night; void-skip keys off the first VISIBLE layer | ✅ 2026-11-28 (IAB drive: toggle → 0 absent both styles) |
| Marker frames under file:// | open from disk | Pin icons render (script-flavour markers.js; Chrome blocks fetch + sync XHR on file:// pages) | ✅ 2026-11-28 (headless file://: sprites visible) |
| Guides browser | `Guides` button (count badge) | Drawer with 24 guides / 1,484 rows; accordion fold+fade; search across titles/regions/info; region chips; security/take-value tags | ✅ 2026-11-28 (IAB drive: banks expanded, chips rendered) |
| Guide fly-to + breathing pin | `Show on map` per row | Map flies to the row's exact pin (locationIds binding), pin panel opens, the target sprite pulses 1.0–1.3× over a two-tone ring until drag/Esc/new flight | ✅ 2026-11-28 (IAB: z14 tiles at target, panel opened; pulse motion itself unobservable in the suspended-render harness — code path pinned by the pulse-chain fix) |
| Found tracker | row checkboxes + pin-panel Found toggle | localStorage per game (site pin ids); found pins dim to 30%; per-guide "n/m found" + bars; drawer total; session tally | ✅ 2026-11-28 (IAB: 2/22 banks, bar 9%, "2/1,484 found") |
| Uniform guide heads | drawer list | One line per guide: category-only title (boilerplate stripped), bar, fixed-width "n/m found"; no wrapping | ✅ 2026-11-28 (IAB screenshot) |
| Drawer filters + sort | "unfound only" checkbox, region select, sort select | Rows filter by found-state + region; sorts: site order / A→Z / take value ↓ (top-end parse) | ✅ 2026-11-28 (IAB drive: take-value sort ordered banks $135k→$100k; filters rendered) |
| Remaining haul | drawer sub-line | Sum of top take values across unfound rows, formatted $ | ✅ 2026-11-28 (IAB: $2,003,700 remaining haul displayed) |
| Progress export/import | Export / Import buttons | JSON file of pin ids round-trips through localStorage | 🔬 manual-only (download/upload need a real browser) |
| Hover ping | guide row hover | 700 ms fading ring at the row's pin | 🔬 manual-only (hover+animation) |
| Personal notes | pin panel textarea | Autosaved per pin (localStorage), survives reload | ✅ 2026-11-28 (IAB drive: typed → reload → persisted) |
| Route planning | pin-panel "Add to route" | Ordered stops persisted; polyline + numbered badges on the map; clear button | ✅ 2026-11-28 (IAB drive: 2-stop route, blue line + numbered badges + panel, hash write-back) |
| Pin clustering | zoom below ~z12.7 (s < 20px/z14-unit) | Count bubbles on a screen grid; found-ratio green underline; fully-found clusters dim; click zooms in | ✅ 2026-11-28 (IAB drive: z11 bubbles 1–79, sprites at z14; LOD-scale gate bug caught by this drive and fixed) |
| Category fade | untick a category | Pins fade to 18% instead of vanishing | ✅ 2026-11-28 (IAB drive: ATM unticked → checkbox greys, sprites fade) |
| Deep links | `#map=<key>&pin=<id>` | Boots/flys to the pin; flights write the hash back (replaceState); same-map hash changes fly instead of reload | ✅ 2026-11-28 (IAB drive: flight wrote `…&pin=1090138`) |
| Auto Night | open the map after 19:00 / before 07:00 | Initial Night-map state follows the clock; afterwards the checkbox is the user's | 🔬 manual-only (time-of-day) |
| Ground-truth check | `check-ground-truth.mjs <key>` | ONE live CDN tile byte-compared at the registry axis shape; MISMATCH = transposed mirror | ✅ 2026-11-28 (leonida: 12,993 B, md5 109d4fc3…, OK at yx) |
| Guides refresh diff | `fetch-guides.mjs <game> --diff` | Refetch + locationId-keyed diff report (+added/−removed/~renamed) before overwriting | ✅ 2026-11-28 (live run: +0/−0/~0 same-day capture; unit-pinned diffGuides) |
| Upstream drift check (MANUAL) | `check-upstream.mjs <game>` | One-shot live-vs-local slug+row-count report; never scheduled | ✅ 2026-11-28 (live run below) |
| WebP tiles | `build-bundle.mjs --webp-tiles` | Tile pyramid converted to WebP (bundle-only, archive keeps JPEGs), payload tileExt=webp | ⚙️ build measured (see commit) |
| PWA wrapper | `build-bundle.mjs --pwa` | manifest.webmanifest + cache-first sw.js generated; SW registration guarded to http(s) | ⚙️ 2026-11-28 (files + wiring unit-pinned; runtime install needs serving) |
| Bottom-sheet drawer | viewport ≤ 640px | Drawer becomes a 56vh bottom sheet; pin panel fits narrow viewports | 🔬 manual-only (narrow viewport) |

Notes: the IAB test harness suspends rendering for backgrounded tabs (rAF
never fires), so animated/mouse-dependent behaviors carry 🔬 or were verified
against the static state each feature leaves behind. file:// viewer boot stays
outside browser automation (goto rejects file:); headless Chrome at file:// is
the boot verifier of record.
