# Bugs and fixes

Every bug found in this project, with the evidence that found it and the evidence that
fixed it. Ordered roughly by severity.

The point of this file is not the list — it's that **almost every one of these was
initially misdiagnosed**, usually by me.

---

## The critical z→z14 unit bug

**Severity: critical. This was the big one.**

### Symptom

The map showed scattered disconnected chunks with large black voids at every zoom except
z14. Reported by the user as "huge gap when the zoom isn't z14".

### Root cause

`tileOrigin()` converted a tile's coordinates to z14 units, then multiplied by the wrong
scale factor:

```js
// BROKEN
const s = Z_MAX - z;
const wx = x << s;                          // z14 units
const scale = TILE * Math.pow(2, zoom - z); // ← screen px per LOD-TILE
return [(wx - cx) * scale + W / 2, ...];
```

`wx` is in z14 units, but `scale` is px **per LOD tile**. The two differ by exactly
`2^(Z_MAX - z)`. The correct factor is `pxPerUnit()`:

```js
const scale = TILE * Math.pow(2, zoom - Z_MAX);  // px per z14 UNIT
return [(wx - cx) * scale / (1 << s) + W / 2, ...];
```

The error factor is `2^(Z_MAX - z)`:

| zoom | error factor |
|------|--------------|
| z14  | 1× (invisible) |
| z13  | 2× |
| z12  | **4×** |
| z11  | 8× |

**Exactly zero at z14** — which is why it survived so long. Every zoom I tested by hand
was z14.

Tiles were not missing. They were being drawn **off past the screen edges**, leaving bare
`#0a0a0c` background.

### Evidence

Instrumented `drawImage` to record actual on-screen tile pitch:

| zoom | pitch before | pitch after | correct | tiles in viewport |
|------|--------------|-------------|---------|-------------------|
| z12  | 1024px       | 256px       | 64px   | 2 of 144 → **30** |
| z13  | 512px        | 256px       | 128px  | 6 of 244 → **30** |
| z14  | 256px ✓      | 256px       | 256px  | unchanged |

### Why it was missed for so long

Three separate false confirmations, in order:

1. **The data was verified complete.** `verify: 10154/10154`. I treated that as
   "rendering is fine". Data completeness and correct rendering are independent claims.
2. **The site genuinely does have void padding.** `assemble-check.mjs` proved it: 3342
   blank tiles, all one md5, confirmed identical on the live CDN. So "there are gaps" had
   a *correct* explanation available, and I stopped looking.
3. **The legend filled 98% of the viewport.** Translucent region fills covered the void,
   so screenshots looked plausible. Fixing the fill→outline change is what finally made
   the void obvious.

The 4× error factor also exactly matched the 4× void-blob-to-rect ratio I kept
recomputing. I read that as confirmation. It was the bug announcing itself.

### Fix

`tileOrigin` now divides by `1 << s`. Introduced `pxPerUnit()` as the single conversion
factor for anything converting screen deltas to `cx`/`cy`.

Commit `0b3064b`.

### Collateral bugs fixed in the same pass

All downstream of the same confusion:

- **Pan 4× too fast at z12** — `pointermove` used the LOD tile scale
- **124 px jump at `.5` zoom boundaries** — wheel anchor used the LOD scale
- **Double-click landed ~460 px off** — panned at pre-zoom scale instead of post-zoom
- **Overlays inflated 2–4×** — `drawOverlay(zf, …)` used the LOD zoom instead of true
  fractional `zoom`
- **Pins unclickable at non-integer zoom** — rendering used `zf`, hit-test used `zoom`;
  the fix realigned them
- **Legend `fillStyle` leak** — labelled regions rendered opaque
- **Pinch `d = 0` → `NaN` zoom** — permanently bricked the view

---

## 1. The tile extent was 87% wrong

**Severity: critical.**

The first download used `x8144..8172 y8152..8168` — **493 tiles per layer**, established
by probing a **step-4 sparse grid**. The true extent is `x8128..8191 y8131..8189` —
**3,776 tiles**. The measured rect contained only 13% of the map.

Consequence: the map rendered "whole" only at z14 (where a single tile carries a lot of
area) and was visibly torn everywhere else. Plus **no legends at all**, because the API
was never fetched.

### Fix

`debug-extent.mjs` — ring expansion from known-good tiles. Rings at distance 1–6 contained
real tiles; ring 7 was entirely 403. Exhaustive, not sampled.

Commits `6ae15d8` (rect), `5c73ac1` (legend data).

---

## 2. Overlays silently missing under `file://`

**Severity: major.**

The user opened `index.html` directly from disk. Map tiles loaded; **legend and pins did
not**. No error, no message — just a bare map.

```js
fetch('overlay.json')  // under file:// → "Failed to fetch"
```

Chrome assigns `file://` pages an **opaque origin**, which blocks sibling `fetch()`.
`<img>` requests are *not* subject to the same restriction, which is why tiles appeared
and overlays didn't — an asymmetry that made this very confusing to diagnose.

### Fix

`src/pipeline/build-viewer-data.mjs` now emits the data twice:

- `overlay.json` — fetched at runtime (HTTP)
- `overlay.js` — `window.__OVERLAY__` via `<script src>` (works everywhere)

Loader prefers the global, falls back to fetch, and **reports total failure explicitly**
rather than rendering a bare map.

Commit `327db3c`. Verified: `file://` → 18 regions / 979 pins, `http://` → same.

---

## 3. Loading counter never reached idle

**Severity: minor.**

The viewer showed a permanent "loading" state. `pending` was incremented when a tile
request was dispatched but never decremented on `onload`/`onerror`.

### Fix

Track requested and settled counts separately.

---

## 4. Two bugs in my own test scripts

Worth recording, because they produced *false evidence* — the most dangerous kind of bug.

### `probe-lowzoom.mjs` used the wrong shift

```js
const s = 1 << (14 - z);   // BUG: shift amount is 1<<2 = 4
```

should be `const s = 14 - z;`. This probed **entirely wrong coordinates** and reported "no
real tiles outside the rect" — a confident, wrong answer that nearly closed the
investigation prematurely.

Also imported a non-existent `fetchBuffer`.

### A diagnostic falsely reported "54 missing tiles"

Bad `Math.ceil` in the viewport arithmetic. It claimed 54 in-rect tiles were absent,
which contradicted `verify: 10154/10154`.

I **retracted it** and wrote `window-truth.mjs` with exact arithmetic, which returned 0
missing. Commit `bb79af8` — the retraction is in the message, deliberately, so the
history shows the mistake rather than hiding it.

> Lesson: a diagnostic that contradicts a verified count is more likely wrong than the
> verified count. Stop and re-derive before believing it.

---

## 5. Subagent's "CDN access-blocked" claim was false

A research agent reported the CDN was blocking downloads. **False.** In-range z8/z14
coordinates returned `200` JPEG; only out-of-range keys returned `403`.

The agent conflated *access denied* with *tile does not exist*. `check-access.mjs` was
written to settle it empirically. Commit `b0a1520`.

---

## 6. Pin legibility "fix" that did nothing

User: *"that didn't do shit"*.

Pin radius floor 1.5 → 2.5px plus a dark outline (commit `8fe039b`) was a **correct but
irrelevant** change. The pins were rendering fine; they were misplaced and the overlay
wasn't loading at all. Styling a broken position is not a fix.

---

## 7. The top layer painted void over real imagery

**Severity: major. Found by an inventory audit, not by looking at the map.**

`check-layer-conflict.mjs` had already hypothesised this and printed the evidence — but
nobody acted on it, because at the time the map was broken in a much more obvious way and
5 black tiles out of 3,776 didn't look worth chasing.

`LAYERS` paints `titles-v1` first, then `clean-v1`. Both layers are **checked by
default**. So wherever `clean-v1` is void and `titles-v1` has real imagery, `clean-v1`
stamped opaque black on top of it.

### The audit's numbers were themselves wrong

The agent reported 5 conflicting coordinates. Measured properly:

| coord | `titles-v1` | `clean-v1` | real conflict? |
|-------|-------------|------------|----------------|
| 8166/8158 | 5,5,9 | 0,0,0 | **yes** |
| 8160/8166 | 4,4,4 | 0,0,0 | **yes** |
| 8170/8165 | 7,6,4 | 0,0,0 | **yes** |
| 8145/8161 | 0,0,0 | 0,0,0 | no — both void |
| 8165/8171 | 0,0,0 | 0,0,0 | no — both void |

**3 real conflicts, not 5.** `check-layer-conflict.mjs` classifies by byte size
(`size === 2401`), so it flags a coordinate whenever *either* layer is the 2401-byte
placeholder — including the case where both are.

Two more corrections that came out of measuring:

- **Void decodes to `0,0,0`**, not the canvas background `#0a0a0c`. I assumed the
  background colour and would have shipped a check that never matched.
- **Genuinely dark real tiles exist.** `titles-v1` at 8165/8171 is `0,0,0` at its first
  pixel while still being real imagery. So single-pixel sampling would *hide* map data —
  strictly worse than the bug being fixed. The check requires the **whole 8×8 sample** to
  be black.

### Fix

Only the bottom-most enabled layer paints unconditionally; layers above skip
all-black tiles so the layer beneath shows through.

Verified: canvas pixel at 8166/8158 is now `9,11,17` (imagery surviving) instead of
stamped black. Pitch still 256px at z12/z13/z14, 18 regions intact.

Commit `eca904e`.

> A diagnostic that prints "hypothesis confirmed" and is then ignored is worse than no
> diagnostic — it looks like the question was settled. This one sat unacted for the whole
> life of the project.

---

## 8. The WAF refused every non-browser client for a day

**Severity: major, external.** Nothing in the repo was wrong — the pipeline's data source
stopped talking to us.

For at least one day in 2026-10, **every** request to `mapgenie.io` from a non-browser
client returned **HTTP 701** — Node `fetch` and `curl` alike, with any headers, including
the browser `User-Agent`/`Referer` pair that had settled the earlier 403s
(`src/lib/config.mjs:9-14`). The next day the same code got `200` again. Headers are ruled out
as the trigger, so this was not the old header check recurring; the behaviour is consistent
with TLS-fingerprint filtering at the Fastly WAF, and is recorded as an observation — the
WAF's internals were not chased.

Two facts are what actually mattered:

- **The blocked host was not the whole dependency set.** `tiles.mapgenie.io` and
  `media.mapgenie.io` kept answering `200` throughout, so the tile mirror and the marker
  sprite were never at risk. Only `src/pipeline/fetch-data.mjs`'s two `mapgenie.io` requests — the data
  API (`src/pipeline/fetch-data.mjs:41`) and the page (`src/lib/scrape.mjs:37-41`) — were refused. The
  mirror's own site check is non-fatal (`src/pipeline/mirror.mjs:72-74`); during the block it would
  have printed a spurious warning at worst.
- **The block lifted on its own.** The 2026-10-08 re-fetch recorded below went through the
  ordinary direct path.

### Mitigation

`src/pipeline/fetch-data.mjs` detects the `701` (`src/pipeline/fetch-data.mjs:47-50`) and explains the way out: open
the page and the API URL in a real browser, save them, and re-run with
`node src/pipeline/fetch-data.mjs --page <saved.html> --api <saved.json>` (`src/pipeline/fetch-data.mjs:12-17`).
`src/lib/scrape.mjs`'s brace-scan parser (`src/lib/scrape.mjs:8-34`) recovers `window.mapData`
from the saved HTML, so the browser is needed once, by a human — never inside the
pipeline.

> The header workaround that beat the 403s was worthless here. An offline archive should
> assume a source can start refusing it without warning and without any header it can
> change — see [lessons.md](lessons.md#losing-the-site-must-not-mean-losing-the-archive).

---

## Void-margin drift at the Hallownest z14 y-edges, 2026-10-08 — observation

Re-running the ring-expansion measurement against the live CDN gave different
y-boundaries on the same day:

- One run: `titles-v1` 403'd at y8128–8130 / y8190–8191 (matching the recorded
  rect `y8131..8189`) while `clean-v1` served them — per-set extents differed
  mid-run.
- Later runs the same day: **both** sets served those rows as 200, 2401 B, md5
  `1d38d22441fdf7c52e8033ec5f8b933a` (the recorded void tile), with 403 one row
  outside the 64-aligned block (y8127/y8192) — i.e. the live 403 boundary had
  become the full `y8128..8191` block.

The registry rect stays `x8128..8191 y8131..8189`: it is the largest **stably**
solid rectangle across all sets, and a rect that includes the flappy edge rows
would break `mirror --verify` (absent=0) whenever the CDN flips back.
`src/pipeline/measure.mjs` therefore intersects per-set rects and refuses on drift —
2026-10-08 ruling.

One footnote so nobody chases it: when `src/pipeline/measure.mjs` refuses, Windows sometimes
appends `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76`
**after** the real message — a libuv teardown artifact of `process.exit` with an
open keep-alive socket. Cosmetic: the refusal has already printed, and the exit
stays non-zero (observed 0xC0000409 rather than the intended 1 on the 404 path,
3/3 runs, 2026-10-10).

---

## Data freshness check, 2026-10-08 — passed

A mirror is a snapshot of a moving site, and nothing in `verify: 10154/10154` says whether
upstream has moved since. The check: re-fetch the source through the ordinary path and
diff the counts against the archive.

| measure | live re-fetch | archive |
|---|---|---|
| pins | 979 | 979 |
| pins with descriptions | 638 | 638 |
| pins with images | 191 | 191 |
| root regions | 18 | 18 |
| markers sprite size | 40,535 B | 40,535 B |

Identical — the upstream data has not drifted since the capture. The live side was
re-fetched 2026-10-08 through the normal direct path; the archive column was re-confirmed
against `out/data/hollow-knight/hallownest/` in this session (979 pins, 638 with `desc`,
191 with `img`, 18 regions, `markers.png` 40,535 bytes). Four of the five counts fall
straight out of `src/pipeline/fetch-data.mjs`'s own output (`src/pipeline/fetch-data.mjs:69,84,95`); the image count
is a one-liner over `pins.json`.

> Identical counts are cheap confidence — one script run, five numbers. See
> [lessons.md](lessons.md#re-fetch-the-source-and-diff-against-the-archive).

---

## Rejected designs

Not bugs — designs that were measured and abandoned.

| Idea | Why rejected |
|---|---|
| Generic bounds discovery for any MapGenie map | Stalled on map 4 of a 10-map sample; seed search too slow, planner emitted a stale 10,922-tile block |
| `Website-downloader` (`wget --mirror`) | Cannot discover JS-generated raster tiles; no browser headers → WAF 403 |
| PMTiles | Loose files already work. Conversion is unnecessary complexity for one personal archive |
| `mbutil` | Converts existing tile files to MBTiles; does **not** download from a custom template |
| Layer as a lib directory | `src/lib/` was being used for both npm modules and scripts; moved to `tools/`-style flat files |

---

## Open issues

All fixed as of 2026-10-12 (Phase 3c, commits `d484c15`, `a3bf4d8`, `7edb272`). The
former table:

| Issue | Status |
|---|---|
| `absent` counter never resets between views | **Fixed** — `dead` Set of 404'd URLs, recounted per `draw()`; status line shows `viewMissing` for the current window only (`out/viewer/index.html:184,645`) |
| ~4× over-fetching per view | **Fixed** — exact-coverage window `floor(cxT − half) .. ceil(cxT + half) − 1`; ~5×3 tiles per layer at a typical viewport instead of ~9×8 (`out/viewer/index.html:587-592`); `window-truth.mjs` still reports `MISSING = 0` at every zoom |
| ~191 pin images not mirrored | **Fixed** — `src/pipeline/fetch-pin-images.mjs` mirrors them to `out/media/<game>/<slug>/`, payload rewrites `p.img` only when the file exists, panel `<img onerror>` falls back to a dot. Verified: pin 428546 renders at 1919×1079 from `../media/hollow-knight/hallownest/428546.png` |
| Double-click slides the clicked point by 2× the click offset | **Fixed** — handler now uses the wheel's exact `s0`/`s1` anchor algebra; measured drift 0px (`out/viewer/index.html:717-730`). Suite flipped from pinning the defect to guarding the fix |
| Double-click at z14 pans the map | **Fixed** — pan runs only when the zoom actually changed, so a clamped double-click is a no-op |

Closed since this list was first written: *"no automated regression test / no test suite
at all."* `test/coord-conversions.test.mjs` exists now (commit `7d45dfe`; 15 tests, 61
checks, 7 mutants, all passing) — see [coordinate-tests.md](coordinate-tests.md). It used
to pin the two double-click defects rather than fix them; as of Phase 3c it guards the
fixes.---

## Phase 5 — hub defects found in review

### Retry after Cancel aborted instantly

**Symptom.** Download all → Cancel → Download all left the job parked at
`not-added` / `cancelled` with no process running.

**Cause.** `cancelled` is a set of map keys, and the cancel handler adds every map
the job had queued. `runStep` checks that set before spawning, so the second run
stopped at its first step — the flag outlived the run it belonged to.

**Fix.** `src/server/serve.mjs` deletes each map's key from `cancelled` immediately before that
map's pipeline starts. Cancel still stops a job that is already running.

### The View link silently opened the default map

**Symptom.** View on any ready map opened Hallownest instead of the selected map.

**Cause.** The href was built with `encodeURIComponent(key)`, producing
`#map=game%2Fslug`. The viewer's pattern
`/^map=([a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)$/` requires a literal slash, so the
match failed and `getMapKeyFromHash()` returned `DEFAULT_MAP`. Nothing logged an
error — the wrong map simply loaded.

**Fix.** HTML-escape the key, but leave the slash literal.

### Relative View href 404s from the hub root

**Symptom.** View returned 404 when the hub was opened at `/`.

**Cause.** The server maps `/` to `hub.html`, so a relative `index.html` resolved to
`/index.html`, which does not exist.

**Fix.** Use the absolute `/viewer/index.html#map=<game>/<slug>`.

### A reload mid-download showed a Download button

**Symptom.** Refreshing the hub while a map was downloading replaced Cancel with
Download, and the progress bar froze.

**Cause.** The status poll was only started by a user action. The first render used
catalog statuses, which are computed from disk and therefore report `not-added`
until the overlay exists — even though a download is in flight.

**Fix.** After the initial `loadCatalog()`, re-read `/api/status` and start polling
if any job is active.---

## Phase 5 — defects found while using the hub

Three of these are still open; each records the evidence measured at the time so a
later fix starts from numbers rather than a description.

### Progress bar freezes partway and can move backwards

**Symptom.** During a tile download the bar climbs to roughly a quarter of its
width and then stops, while the download itself continues. Occasionally it drops a
little before resuming.

**Evidence.**
- `src/lib/tiles.mjs:110` reports only every 25th tile, and `progress()` in
  `src/lib/http.mjs` writes that one line to **stderr** with `\r` and no newline.
- `src/server/serve.mjs:126-127` takes **any** `(NN%)` from **any** line of the child's
  stdout *or* stderr and overwrites the whole progress value:
  `progress = base + (pct / 100) * span`. There is no notion of a stage's
  percentage being higher than the previous one.
- Consequently one step can emit two percentages from two different denominators.
  `src/pipeline/mirror.mjs` prints the download counter (`done/total`, tiles band 5–75) and
  then `verify: present/expected (Z%)`, which re-enters the *same* band. A run
  that ends with missing tiles therefore moves the bar backwards from 75 to
  `5 + 0.7 × Z`.
- `downloadPlan` uses bare `fetch` (`src/lib/tiles.mjs:60`) instead of
  `fetchWithRetry`, so it has **no `AbortSignal.timeout`**. One socket that never
  answers leaves `pmap`'s `Promise.all` pending forever: every worker waits, no
  further `done++` happens, and the bar sits at its last value while the process
  is still alive. *(Fixed 2026-11-05: the fetch now carries
  `AbortSignal.timeout(60_000)` — `src/lib/tiles.mjs:72`; see "The tile fetch
  with no timeout" below.)*
- The card-level bar is the arithmetic **mean** of its maps
  (`out/viewer/hub.html:458`), and maps that have not started contribute 0 while
  the map that just started resets to 0. A `download-all` over an N-map game
  therefore plateaus near `k/N` and steps down at each hand-off — at N=4 that is
  the "barely a quarter" reading.

**Not yet isolated.** Whether the observed freeze is the hung socket, the
`verify` regression, or the card mean has not been separated by measurement. The
discriminating test is to log the raw `(NN%)` lines with their stage for one map
and watch `done` against `verify`'s numbers.

**Fix direction.** Make progress monotonic in `setMapStatus` (ignore a value lower
than the current one unless the stage changed), give `downloadPlan` the same
timeout as `fetchWithRetry`, and drive the card bar from completed-map count plus
the active map's own progress rather than a mean.

### The size estimate under-reports by up to 12×

**Symptom.** A map shown as "~12 MB" in the hub downloads as 110 MB. For
`assassins-creed-freedom-cry/caribbean-sea` the factor is 9.2×; for
`onimusha-way-of-the-sword/kiyomizu-dera-temple` it is 11.8×.

**Measured.**

| Map | locations | estimate | actual | ratio |
|---|---|---|---|---|
| Caribbean Sea | 147 | ~12.5 MB | 115,831,190 B (110.5 MiB) | 9.2× |
| Kiyomizu-dera Temple | 90 | ~8.25 MB | 97,480,506 B (93.0 MiB) | 11.8× |
| Hallownest (calibration) | 979 | ~74.9 MB | 74,875,184 B (71.4 MiB) | 1.0× |

**Cause.** The model is `1.5 MB + locations × 75 KB`, fitted to Hallownest's
*total* bytes. That total is dominated by things that do not scale with pin count:

| Map | tiles | media | bytes/tile |
|---|---|---|---|
| Hallownest | 32.7 MB (10,154 tiles) | 40.7 MB (191 images) | 3.22 KB |
| Caribbean Sea | 64.0 MB (18,444 tiles) | 51.6 MB | 3.47 KB |
| Kiyomizu-dera Temple | 56.0 MB | 41.4 MB | — |

Media is 40–52 MB per map and nearly flat in pin count (Hallownest has 979 pins
and the *least* media). Tiles scale with the **plan size** — `rect` area times the
zoom range — which the estimate never looks at, even though `src/pipeline/measure.mjs` has
already computed the rect and `buildPlan()` can enumerate the exact tile count
before a single byte is fetched.

**Fix direction.** Estimate from the plan: `tiles = Σ over zoom levels of rect area`
× ~3.4 KB, plus a ~45 MB media allowance for a map that has any pin images. Both
terms are computable at Add time. Failing that, report "unknown" rather than a
number that is an order of magnitude low.

### A hub-measured map's rect runs to the corner of the tile world

**Symptom.** `assassins-creed-freedom-cry/caribbean-sea` renders as a strip of
tiles laid out along one axis instead of a filled map area, and its tile count
(18,444) is out of proportion to its 147 pins.

**Measured.** Both of the maps added through the hub have a rect whose maximum sits
exactly on the last tile index of the z14 world (2^14 − 1 = 16383):

| Map | rect at z14 | width × height | maxX, maxY |
|---|---|---|---|
| Caribbean Sea | x 16276..16383, y 16256..16383 | 108 × 128 | 16383, 16383 |
| Kiyomizu-dera Temple | x 16256..16376, y 16256..16383 | 121 × 128 | 16376, **16383** |
| Hallownest (hand-measured) | x 8128..8191, y 8131..8189 | 64 × 59 | 8191, 8189 |

Every planned tile of Caribbean Sea exists on disk — z14 is 3456/3456 (54 × 64) and
z15 is 13824/13824 (108 × 128), with no 403s. So ring expansion had no 403
boundary to stop at: the site serves **void-padding JPEGs** across the whole rect,
and the ring walk ran until it hit the edge of the tile world. The rect is the
world corner, not the artwork.

This is the same distinction `tile-pipeline.md` records for Hallownest — status
code alone cannot separate imagery from padding, only the content blob can — but
the hub's Add path uses plain ring expansion, which stops on 403. Hallownest's rect
was measured with content analysis and never touches a world edge.

The visible consequence is geometric: the real artwork occupies a band inside a
rect that is mostly padding, and the aspect ratio is wrong (Caribbean Sea's rect is
108 × 128, portrait, while its pins span 38.3 × 36.1, square). Placement and
fit-zoom are derived from the rect, so the tiles look laid out along a strip.

**Fix direction.** After ring expansion, walk the rect's tiles and trim rows and
columns that are uniformly void (the content-blob test already used for
Hallownest), and refuse a measured rect that touches a world edge. Both hub-added
maps need re-measuring; their downloaded tiles stay valid.### A failed download cannot tell what is already correct

**Symptom.** After a network drop or any step error the row offers Download
again, and pressing it re-runs the pipeline. Nothing reports what was already
fetched, and nothing checks whether the files that do exist are complete — so a
damaged file is skipped forever instead of being refetched.

**What each step actually does on a retry.**

| Step | Retry behaviour | Checks content? |
|---|---|---|
| measure | skipped when the key is already registered (`src/server/serve.mjs:151`) | n/a |
| mirror (tiles) | skips any destination that exists (`src/lib/tiles.mjs:54-55`) | **no** |
| fetch-data | refetches the API and page every run | n/a (always fresh) |
| fetch-pin-images | skips when the local file exists (`src/pipeline/fetch-pin-images.mjs:33-35`, a bare `stat`) | **no** |
| build-viewer-data | rebuilt from scratch every run | n/a |

The pipeline is resumable **by existence**, not by verification.

**Why existence is not enough.**

- `verifyDisk()` counts presence only: `present++` for anything `existsSync`
  accepts (`src/lib/tiles.mjs:110-116`). It never looks at size, and never checks
  that the bytes are a JPEG. A zero-byte file, an HTML error page written by some
  other tool, or a tile from an older, wrong rect all count as present.
- The download path accepts a body that merely starts with `FF D8`
  (`src/lib/tiles.mjs:86`). It does not check for the `FF D9` terminator or compare
  against `Content-Length`. A response truncated by a dropped connection *after*
  its first two bytes passes, and is renamed into place as valid.
- Tile writes are atomic (`.part` then `rename`, `src/lib/tiles.mjs:101-103`), which
  survives a crash mid-write. It does not help when a bad body is accepted whole:
  the rename happens either way.
- **Pin images are atomic (BACKLOG 3, `50388bb`) — this defect no longer exists; do not
  re-fix it.** `src/pipeline/fetch-pin-images.mjs:85` writes through `writeFileAtomic`
  (`.part` then rename, `src/lib/atomic.mjs`), and the script header records why pins
  deliberately get no magic-byte check: the formats legitimately vary, so write-atomicity
  is what makes truncation-at-write impossible, not a sniffed signature. A zero-byte
  leftover from before the fix fails the size>0 gate and is re-downloaded.
- `src/pipeline/fetch-data.mjs` writes atomically now too (same commit, `50388bb`): every
  payload write — `map-data.json`, `regions.json`, `pins.json`, the marker sprite — goes
  through `writeFileAtomic` (`src/pipeline/fetch-data.mjs:57`, every write below it).
- `src/pipeline/mirror.mjs --verify` exists and exits non-zero on holes, but the hub never
  calls it: `addMap()` invokes `src/pipeline/mirror.mjs <key>` only (`src/server/serve.mjs:164`). The one
  command that would report a damaged archive is not on the retry path.
- Leftovers are never reaped: a killed write leaves its `.part` file behind, and
  a failed measure leaves `out/.measure-<game>-<slug>.json`.

**Net effect.** A retry after an error does avoid redownloading tiles that are
present — but it gives no assurance about the files that are present, and it
reports nothing. The button reads as "start over", the behaviour is "trust
everything already on disk blindly", and neither is what the operation should
mean.

**Fix direction.** Put verification on the retry path: run `src/pipeline/mirror.mjs --verify`
first, widen `verifyDisk()` to reject empty and non-JPEG files (SOI **and** EOI,
plus an optional size cross-check against the manifest), route pin images and
data files through the same `.part` + `rename` write, and have the hub fetch only
what the report marks missing or mismatched. Clear stale `.part` files and
`out/.measure-*.json` at the start of a run. Until then the row should say what
it is about to do ("verify and resume") rather than just "Download".

**Progress — the tile half is fixed, but not in `fdb5d38` as this section
first claimed.**

- `isCompleteJpeg(buf)` requires SOI **and** EOI, so a severed frame no longer
  passes. `downloadPlan` validates with it instead of the two-byte SOI test.
- `onDiskComplete(dest)` reads only the 2-byte head and the 2-byte tail, so the
  resumable skip is a real integrity check at constant cost rather than a full
  read per tile. **The call site was added in `fdb5d38`; the function was
  not.** See "The download that downloaded nothing" below — the missing
  function made every download a silent no-op, and it took until `049ec3e` to
  land.
- `verifyDisk()` classifies a damaged file as `corrupt`, separately from
  `missing`; zero-byte files are rejected without a read.
- `src/pipeline/mirror.mjs --verify` prints the corrupt set, records it in the manifest, and
  returns false when any exist.

Still open from this section: stale `.part` / `out/.measure-*.json` files are never reaped.
The rest is fixed since this text was written — pin images and the payload writes go through
`writeFileAtomic` (BACKLOG 3, `50388bb`), and the hub runs `mirror.mjs --verify` as its own
per-map verify step (`src/server/serve.mjs:467`).

---

## The download that downloaded nothing

**Severity: critical. Every download of every map was a silent no-op.**

### Symptom

Adding a map from the hub failed at the end with a full-page error:

```
download: saved=0 skipped=0 absent(403)=0 failed=0 in 0s
verify: 0/5461 tiles present (0.0%)
MISSING 5461 tiles, e.g.:
  onimusha-way-of-the-sword/kyoto-imperial-palace/default-v2/8/127/127.jpg
```

Re-running changed nothing. The same map measured fine (`src/pipeline/measure.mjs` found
the real 4096-tile rect and 1977 non-blank tiles at z14), so the site was
reachable and the tile URLs were correct.

### Root cause

`downloadPlan()` called a function that did not exist:

```js
if (await onDiskComplete(dest)) {   // src/lib/tiles.mjs:62
```

`onDiskComplete` was **never defined in the repo**. The call site arrived in
commit `fdb5d38` ("verify tiles by frame, not by existence"); the function
did not, so every job threw a `ReferenceError` on its first line.

The throw was invisible because `pmap()` traps a per-item error into
`{__error}` and `downloadPlan()` discarded the results array entirely. So
every tile failed, no tile was saved, no tile was skipped, and — the part that
made this so confusing — **no tile was reported as failed either**. The
counters all read zero because zero is what a thrown error looks like when
nothing is watching for it.

This is the same shape as the mistake `knowledge/lessons.md` records for the
sampled probe: a measurement that never happened looks exactly like a
measurement that found nothing. Here it was not even a measurement — it was a
crash wearing a measurement's clothes.

### Why it survived the previous commit

`fdb5d38` was written and merged with a test that exercised `isCompleteJpeg`
and `verifyDisk` directly, but nothing ran the *download* path. The function
that was missing was on the path the test did not cover.

### Evidence

```
$ node -e "import('./src/lib/tiles.mjs').then(m=>console.log(Object.keys(m)))"
[ 'buildPlan', 'downloadPlan', 'isCompleteJpeg', 'verifyDisk' ]
```

`onDiskComplete` is not exported and not present. `grep -rn onDiskComplete`
returned the call site, a doc comment describing a function that was never
written, and nothing else.

### Fix

`onDiskComplete()` is now defined (`src/lib/tiles.mjs`): it stats the file, reads
only the 2-byte head and the 2-byte tail, and requires the JPEG SOI/EOI
markers. The resume gate is a real integrity check at constant cost — no full
read per tile.

`downloadPlan()` also inspects the `pmap` results and records any `{__error}`
as a failure, so the next silent no-op fails loudly.

### Verified

```
$ node src/pipeline/mirror.mjs --verify onimusha-way-of-the-sword/kyoto-imperial-palace
verify: 5461/5461 tiles present (100.0%)
on disk: 17.9 MB
OK: mirror complete.

$ node src/pipeline/mirror.mjs onimusha-way-of-the-sword/kyoto-imperial-palace
download: saved=0 skipped=5461 absent(403)=0 failed=0 in 0s
verify: 5461/5461 tiles present (100.0%)
OK: mirror complete.
```

The second run skipping all 5461 tiles also proves the resume gate, not just
the download, is correct.

> **Rule.** A concurrency helper that traps per-item errors must have its
> results inspected. `pmap` returning a value nobody reads is the same as
> `pmap` not existing. And a function that a commit's message describes as
> added must exist — `git show <sha> | grep -n onDiskComplete` is a five-second
> check that would have caught this.

---

## The 403 that was a wrong path, not a block

**Severity: moderate. Cost every onimusha map its pin icons.**

### Symptom

```
$ node src/pipeline/fetch-data.mjs onimusha-way-of-the-sword/kyoto-imperial-palace
markers/markers.json skipped: HTTP 403
markers/markers.png skipped: HTTP 403
```

The tiles, the API and the page all fetched fine, so the report read as "the
marker assets are blocked". The user checked the same URLs in a browser on
the same network and saw them work.

### Root cause

The marker sprite URL was **constructed** rather than read:

```js
`${MEDIA_CDN}v2/assets/prod/games/${map.game}/markers/${f}?v=2`
```

The version segment is part of the asset *path* and it differs per game:

| Game | Path | Status |
|---|---|---|
| hollow-knight | `/markers/markers.json` | 200 |
| assassins-creed-freedom-cry | `/markers/markers.json` | 200 |
| onimusha-way-of-the-sword | `/markers/markers.json` | **403** |
| onimusha-way-of-the-sword | `/markers/v38/markers.json` | 200 |

S3 answers `403 AccessDenied` for a key that does not exist — the same status
it would use for a genuine denial. So the 403 was **not** evidence of a block;
it was evidence of a wrong URL. A browser shows the right URL because the
page's `MARKER_IMAGES_URL` points at it.

### Fix

`extractMarkerBase()` in `src/lib/scrape.mjs` reads the markers base out of the
page HTML (with or without the `/vNN/` segment) and normalises a
protocol-relative `//host` to `https://`. The page is now fetched **once** and
reused for both the `mapData` blob and the marker base.

The 1x pair is used, not `@2x`: the viewer draws each frame at its raw size
(`out/viewer/index.html:287`), so an `@2x` sheet would double every pin, and
the frame map and the sheet must be the same scale or frames land on the
wrong pixels.

### Verified

All four archived maps now download both marker files. For the three that
already had them the bytes are unchanged (`hollow-knight` 2963/40535,
`assassins-creed-freedom-cry` 2200/20138, `onimusha` 5840/58711). For
`kyoto-imperial-palace` the sheet is 330×396 and its 83 frames exactly fill
it, and all 13 of the map's category icons are found in the frame map.

> **Rule.** A 403 from a CDN is a claim about *the key*, not about the
> requester. Before treating it as a block, fetch the URL the page itself
> uses and compare. `?v=2` in a query string looks like a cache-buster; the
> same version as a *path* segment is the whole address.

---

## The terminal that opened on every click

**Severity: annoyance. Every Download flashed a console window per step.**

### Symptom

Clicking Download in the hub opened a black terminal window. Six pipeline
steps meant six windows (or one appearing and disappearing repeatedly).

### Root cause

Windows gives a spawned process its own console window unless it is told
otherwise, and neither `spawn` call site said so:

- `src/server/serve.mjs:115` — the mirror / fetch-data / build steps
- `src/scripts/ctl.mjs:49` — the detached server itself

### Fix

`windowsHide: true` on both. The child output is still read through the pipes
in `src/server/serve.mjs`, so the hub's log stream and its progress parsing are
unchanged.

> **Rule.** On Windows, `spawn` without `windowsHide: true` is a bug in any
> server that spawns work on a user's behalf. It is invisible when testing
> from a terminal — the child inherits the console — and only appears in the
> packaged app.

---

## The transposed caribbean: the mirror that drew the map sideways

**Found.** 2026-10-24, from user screenshots of
`assassins-creed-freedom-cry/caribbean-sea`: the map rendered as a staggered
mosaic, horizontal island chains ran vertical, a legend region outline sliced
the whole viewport, and pin labels duplicated. Every other registered map was
fine.

**Root cause.** The site's URL template keys the segment order **per map**.
`buildPlan()` (src/lib/tiles.mjs) hardcoded `{z}/{y}/{x}` for every map, but
caribbean-sea's own template is

```
assassins-creed-freedom-cry/caribbean-sea/default-v1/{z}/{x}/{y}.jpg
```

so the mirror requested `/15/A/B.jpg` meaning `y=A,x=B` while the CDN answered
the key `x=A,y=B`. Every tile was filed one transpose off, and the viewer drew
it there: the whole map, its regions and its pins were mirrored across the
diagonal. It went unnoticed because the map's bounds are square
(x 16256..16383, y 16256..16383 at z15 — the void-padded walk reaches the same
corner on both axes), so no key ever 403'd and verify counted every tile
present. It is also half of the old "caribbean reads as a portrait strip"
observation (BACKLOG 5): the true map is landscape.

**Fix.** The registry carries `axis` per map (`'xy'` for caribbean-sea; `'yx'`
implicit everywhere else, verified from every registered map's live page
template via `src/lib/sweep.mjs`'s `pageTileSets`). `buildPlan()` orders the URL
segments by it; the overlay payload carries it and the viewer's tile `key()`
honours it; `src/pipeline/measure.mjs` derives and prints it from the page pattern (and
warns if a map's tile sets ever disagree); `normalizeRegistryMap()` threads it
into the census so registry maps and their censuses address the same key
space. The map was deleted and re-mirrored under the correct order
(5,464/5,464, verify clean), payload and catalog rebuilt.

> **Rule.** The URL template's semantics are per-map facts, like the rect and
> the zoom range: measure them from the page, carry them in the registry, and
> never let a URL builder hardcode one site-wide shape. A square extent makes
> a transposition invisible to counting — only rendering (or the template
> itself) can catch it.

## The collapse that never collapsed (partial edit batches, 2026-11-04)

The ui-ux pass shipped a map-list collapse that did nothing: `mapIndex`
was declared but never incremented, so no row ever gained the `collapsed`
class, while the toggle honestly counted `length - 3`. The same multi-edit
batch pattern also dropped the `hubPanel` id, the viewer HUD block, and the
chevron's hiding rule — every one syntax-valid, every one invisible to
`node --check` and the parse gate. Root cause: a long heredoc edit aborts
on a later anchor and its tail edits silently never re-apply; the parts
BEFORE the anchor persist, producing a plausible half-feature.

Rule: after any multi-edit batch, the browser click-through (or a real
module boot) is the gate — parse checks and reading the diff both missed
it. The static handler's `Cache-Control: no-cache` (same pass) exists
because heuristically cached hub.html made these bugs look like ghosts.

## The suite that passed only where an untracked file existed (2026-11-05)

`candidateSetNames` (3fd34b2) unions every tile-set name the registry has
seen, so hub-added maps stay probeable — and its test asserted that coverage
through the LIVE registry. But `src/lib/maps.generated.json` is gitignored
(50a1e40) and missing on this machine, so the union found nothing to add,
the count landed at 17 against the test's asserted minimum of 18
("unbounded: 17"), and the suite could only pass on a machine whose
untracked generated registry still carried eastern-tokyo's page-specific
sets. Fix (6d5aa84): `candidateSetNames(registry = MAPS)` — every existing
caller unchanged — and the union is pinned through a fixture registry
(`test/sweep.test.mjs`, two tests: default-registry shape and
injected-registry union).

> **Rule.** A test that reads repo state the repo does not commit asserts
> different facts on a fresh clone — it is environment-dependent, and it
> lies quietly. Pin behavior through injected fixtures; the live registry
> is for the runtime, not the suite.

Sibling fix from the same audit: the registry merge itself
(`src/lib/maps.mjs:49-52`) swallowed PARSE errors the same as absence — a
corrupt `maps.generated.json` (one hand-edit's trailing comma) silently
unregistered every hub-added map, and the next Download re-ran the seed
spiral with no hint why. The merge now warns loudly with the recovery path
(`regenerate-registry.mjs`). The `existsSync` guard means the warn cannot
fire on a fresh clone, where the file's absence is normal.

---

## The tile fetch with no timeout (2026-11-05)

`downloadPlan` (`src/lib/tiles.mjs`) was the one fetch on the maintained path
(`src/lib` + `src/pipeline`; the `src/probes/` one-offs also fetch bare, but
they are provenance, not pipeline) that bypassed `http.mjs` and called bare
`fetch` — and Node's fetch has no default timeout, so exactly the hazard
`src/lib/http.mjs:43` warns about applied: one dead connection left a `pmap`
worker pending forever, no retry, no failure line, a frozen mirror run.

Fixed 2026-11-05: the fetch passes `signal: AbortSignal.timeout(60_000)`
(`src/lib/tiles.mjs:72`), the same bound `fetchWithRetry` uses
(`src/lib/http.mjs:16`), and the existing retry loop is the handler for the
resulting throw. Pinned by a stub-fetch test (`test/atomic-verify.test.mjs:208`)
that replaces `globalThis.fetch` and asserts every call carries an
`AbortSignal`.

Same pass, same file: `verifyDisk` re-read every tile in full just to decide
present-vs-corrupt — a 276 MB archive re-read per run (`du -sm out/tiles`,
measured 2026-11-05). Both the resume gate and `verifyDisk` now share
`jpegFrameOnDisk` (`src/lib/tiles.mjs:143`), which stats and reads only the
2-byte SOI head and 2-byte EOI tail: the same integrity check at 4 bytes per
tile.

> **Rule.** A fetch that does not go through `http.mjs` still has to carry the
> same bound — the helpers exist so no call site has to remember this, and the
> one that bypassed them was the one that forgot it.

## The stop that killed a stranger's pid (2026-11-05)

`src/scripts/ctl.mjs stop()` killed whatever process held the pidfile's pid.
After a crash that pid can be recycled by an unrelated process, and `alive()`
only proves *something* owns it — nothing checked *what*. The file also ran its
action on import, so any tool importing it executed `start`/`stop` against the
real hub.

Fixed 2026-11-05: `stop()` verifies the pid is actually node before killing —
`tasklist /FI "PID eq <pid>"` on win32, `/proc/<pid>/comm` on posix
(`src/scripts/ctl.mjs:61`) — and refuses loudly, naming the manual kill
command, whenever the check cannot confirm it (`src/scripts/ctl.mjs:112`). The
dispatch sits behind an `isMain` guard (`src/scripts/ctl.mjs:177`), so
importing is side-effect-free. The pid-image parser is pinned on hermetic
strings in `test/ctl.test.mjs`; the suite never spawns `tasklist`.

> **Rule.** A pidfile is a claim, not an identity — verify the process before
> acting on it, and fail safe: refusing to kill a stranger beats killing one.

## The .part residue that needs no sweep (2026-11-05)

The 2026-11-05 audit proposed sweeping stale `.part` files out of the tile and
media trees; the proposal was rejected. The residue is self-healing by
construction: every write is a temp sibling then a same-directory rename
(`dest.<pid>.part` from `writeFileAtomic`, `src/lib/atomic.mjs:17`; the tile
path writes plain `dest.part`, `src/lib/tiles.mjs:102`), and the plan refetches
anything not on disk as a complete JPEG (`src/lib/tiles.mjs:62`) — so a
leftover `.part` is overwritten and renamed away the next time that tile is
planned and fetched. Residue persists only for tiles that leave the plan
entirely, where it is unread dead weight: the hub and the verify gate read the
real path, never the sibling. A sweep would be code managing a scenario that
mostly cannot persist.

## Two review finds: session-grown viewer caches, an ungated registry write (2026-11-05)

The viewer's tile caches are module-level and `loadMap` never cleared them, so
every tile of every map viewed in the session accumulated until reload, and
`dead.size` inflated the on-screen absent stat with prior maps' entries.
`loadMap` now clears the three caches and resets the counters before applying
the new overlay (`out/viewer/index.html:1004`).

`addMap` (`src/server/serve.mjs:251`) wrote measure's entry under the requested
key without checking that it IS the requested map: `entry.game`/`entry.slug`
come from the page's tile pattern, so a mismatched pattern mirrored the map
into the wrong namespace while showing ready. The add now refuses loudly before
the registry write (`src/server/serve.mjs:263`).

## The ICC gate that refused a whole map, and the browser that settled it (2026-11-06)

Castlevania's Streets of Paris shipped 1173 pin images that are 2560x1440
JPEGs wearing a `.png` name, every one embedding the same 524-byte ICC
profile ("c2"). The optimizer's gate refused profiles outright
(`convertible()`, commit `63a8fb1`), so the map's first conversion pass was a
no-op: skippedUnsafe=1173, savedBytes=0.

Three measurements (`src/probes/icc-canvas-equivalence.mjs`) reshaped the
gate into a two-level ladder (commit `5a1f3a2`):

1. sharp/libvips never colour-converts 8-bit RGB input on re-encode, and
   `space` metadata reports `'srgb'` even for a Display-P3-tagged file
   (libvips classifies by container interpretation, not gamut). The old
   space check guarded nothing — `hasProfile` was the only thing standing
   between a P3 pin and a silent recolour. It also means
   `withIccProfile('srgb')` is a labelling API, not a conversion API, on the
   pinned sharp: the transform degenerates to srgb→srgb identity. The
   industry-standard "convert to sRGB at ingest" (imgix/Cloudinary defaults;
   cwebp strips by default too) is unreachable with this toolchain.
2. Chrome renders the c2 profile pixel-identical to untagged: the probe drew
   a real pin's JPEG and the same pixel values untagged into canvases and
   read both back with getImageData — mean 0, maxAbs 1 over 3.7M pixels,
   saturated corners included. Stripping c2 is browser-proven lossless.
3. The tempting theory "gamma 2.2 ≈ sRGB" is false as rendering: a
   gamma-2.2 clone of c2 rendered mean +48 levels brighter than untagged.
   The same probe proved it has teeth — a genuinely different profile moves
   the pixels — so the c2 result is application, not an ignored tag.

> **Rule.** Never accept a colour transformation you cannot measure. The
> ladder (`src/lib/icc.mjs`) strips only the profile shape a browser provably
> renders as sRGB (exact ten-tag allowlist + the measured c2 table); keeps
> every other profile byte-identically via `keepIccProfile` (the browser
> interprets the WebP exactly as it interpreted the source — libvips copies
> the tag and transforms nothing, both measured); refuses orientation≠1 and
> non-sRGB spaces outright (CMYK through keepIccProfile is documented-buggy,
> lovell/sharp#3906). Every replacement then passes a decode-back round-trip:
> exact dimensions AND per-channel mean *signed* error within ±1 — lossy
> noise is symmetric (|mean| ≤ 0.35 measured at q80), a colour transform is
> not — so a future sharp that starts transforming pixels degrades to a
> refusal, never to a silent recolour.

Result: 1173/1173 strip-routed, 0 refused, 0 failed, 341,166,154 bytes saved
(538 → ~197 MB media). The keep route never fired on this map — every
profile was the c2 shape — it exists for the map that ships something else.
Payload note: conversion must be followed by `build-viewer-data.mjs` for the
map, because the overlay embeds full media paths with extensions
(`overlay.json` went 1173 `.png` refs → 1173 `.webp`, commit `f0fddc7`).

## The record the idle re-run zeroed (2026-11-06)

Every `optimize-images.mjs` run overwrote its map's
`out/.state/optimize/<game>__<slug>.json` record unconditionally, and a
no-op re-run on a fully-converted map wrote `converted=0 savedBytes=0` —
so one idle pass (a hub re-add, a manual sweep) would have made the hub's
storage drawer forget the 341,166,154 bytes the ICC ladder saved on
castlevania-belmonts-curse/streets-of-paris: the drawer reads
`rec.savedBytes` straight off that record (`src/lib/storage.mjs:56`).

> **Rule.** A run that decided nothing must not overwrite the record of a
> run that did. `recordWorthWriting()` (`src/lib/images.mjs`) gates the
> write on any of converted / skippedBigger / skippedUnsafe / failed being
> non-zero; verified live — a re-run reporting `converted=0
> alreadyWebp=1173` leaves the 341 MB record standing (commit `c0bf0bd`).

The same session also fixed the user-level test-integrity-guard hook
(`~/.zcode/hooks/test-integrity-guard.js`, outside this repo): it called
`execFileSync` while importing only `execSync`, so its loopback probe
threw, was caught as "dead", and was cached for five minutes — a false
LOOPBACK TCP DEAD on every test run. Loopback was healthy all along
(probed ALIVE on ::1 and localhost). The hook now probes both stacks and
declares death only if both fail, and its stale-build check skips repos
whose package.json has no build script (this suite imports src/ directly;
there is no build to be stale).

## The toggles that only worked by accident (2026-11-06)

The viewer's Region legend and Pins checkboxes had no change handlers —
the draw loop only read them — so unchecking took effect on the next pan
or zoom that happened to schedule a frame, and the choice reset on every
reload. That is why the region overlay seemed impossible to remove (the
user asked for it to be "transparent"): the control that already existed
was silently broken. Both fixed in one (`fb56f18`): `onchange` now saves
`{legend, pins}` to localStorage (try/catch — file:// origins may refuse
storage and fall back to the checked defaults) and schedules a draw
immediately. The zoom-faded stroke and tint themselves shipped in
`b626240`/`5d7ac56` (knowledge/viewer.md has the rendering record).

> **Rule.** A checkbox that only the render loop reads is a lie — wire the
> change handler and persist the choice, or the user will re-decide your
> UI's defaults every single visit.

## The void beyond the rect is upstream's void (2026-11-07)

User report: blasphemous/cvstodia "has missing tiles" over a large
centre-right area — and neither Verify nor a re-download fixes it. Both
behaviours are correct, and the imagery is genuinely absent UPSTREAM:

- 160/580 pins sit outside the mirror rect (up to 46 z16 units past
  rect.maxX); onimusha-way-of-the-sword/eastern-tokyo has 81/1185 above
  its rect top. Pins come from a different API than tiles and float over
  the site's own tile-less area — mapgenie's viewer shows the identical
  void (probed tiles.mapgenie.io at z16, z12 and z10 for the uncovered
  region: every request 403s, S3 AccessDenied; the live page declares
  max_zoom 16, bounds null, overzoom false).
- Verify passes because it is bounded by the manifest, and the manifest
  is bounded by the measured rect — the plan never contained those
  tiles. A re-download replans the same rect. When this pattern appears
  for real (CDN serving tiles outside the rect), the audit is: pins
  outside rect -> probe the CDN at the pin's tile -> 403 means the site
  shows the same void.

The same session fixed the sibling report: castlevania "won't zoom as
far as the original" — the page declared max_zoom 15, the CDN 403s z15,
and mapgenie upscales z14 tiles at UI z15 (Leaflet maxNativeZoom). The
viewer now does the same (commit `948b069`): measure.mjs records the
declared top as registry `pageMaxZoom`, the payload carries `zoomUiMax`,
and UI zoom clamps there while tile LOD clamps at zoomMax — smoothing on
for the upscale. castlevania's registry entry carries pageMaxZoom 15
(patched; future maps get it from measure automatically).

## VERDICT RETRACTED: the void probes measured the WAF, not the bucket (2026-11-07)

The section above ("The void beyond the rect is upstream's void") is
RETRACTED — the CDN probes it relied on were broken twice:

1. First probes used bare curl: the site's Fastly WAF 403s requests
   without the browser UA + Referer that lib/config.mjs HEADERS carries
   (config.mjs:10, the IFW-U01 rule). Every result was the WAF denying
   the REQUEST, not describing the tile.
2. After adding the mirror's own headers — and even the mirror's node
   fetch stack — the picture got worse, not clearer: verbatim manifest
   keys (tiles verified ON DISK, from all four games) also 403, direct
   and through the tun0 proxy exit alike, while media.mapgenie.io
   answered 200 in the same session. The tiles host entered a
   deny-all-plain-GETs state at some point after ~23:30 on 2026-11-06
   (that evening's downloads and verify still succeeded); the page HTML
   shows no tile-signing machinery, so mapgenie's own viewer is
   presumably broken for tiles too, or they are mid-migration.

> **Rule.** A CDN probe conclusion needs a POSITIVE CONTROL taken
> verbatim from the manifest in the same request batch — a probe series
> of only negative results measures the requester, not the bucket. This
> cost one wrong docs commit (cf5cc52) and one wrong verdict delivered
> to the user.

RESOLVED same session — the deny was PATH-based, not temporal: the site's MapLibre bundle builds tile urls as `window.tilesCdnUrl + pattern` with `tilesCdnUrl = "https://tiles.mapgenie.io/games/"` (read out of map.59fef542.js), so every real tile request carries a `/games/` prefix, while my probes — and only my probes — used the bare un-prefixed path. S3 denies the whole un-prefixed key space (403 AccessDenied for every object, including mirrors of on-disk tiles); the mirror itself was never broken (config.mjs TILES_CDN already carries `/games/`). With the prefix + mirror headers, the outside-rect tiles answer 200.

The rect-too-small hypothesis CONFIRMED and fixed: blasphemous/cvstodia
had 160/580 pins outside the mirror rect (46 z16 units past maxX),
onimusha/eastern-tokyo 81/1185 above its top row. The new
`src/pipeline/extend-rect.mjs <key>` walks each edge outward while the
full edge row/col serves (GET with the mirror headers — HEADS and bare
curl both lie), bounded by the pin bounding box + pad, refuses a
non-rectangular result, and writes the registry atomically. Then the
normal flow fetched the deltas: blasphemous 9,199 → 14,777 tiles,
onimusha +687, both verify clean (expected = present, missing = 0), and
the previously-void east of Cvstodia renders in the viewer.

## The refusal that lied about the shape: the top-rung seam (2026-11-16)

The hub add of `phantom-blade-zero/crimson-forest` (map 1066) refused three
times with "33 absent tiles inside its rect -- the content is not a solid
rectangle". The message was wrong about the cause. `src/probes/crimson-forest-holes.mjs`
swept the declared z15 rect and found all 33 holes in **one column**
(`x=16319`, full height) while z14 over the same footprint was **578/578
present** — a tile-generation seam in the CDN's top rung, not content shape.
The map is actively maintained (320 pins), so waiting was never the fix.

The clamp (`c1fe154`): when the interior sweep finds holes, measure sweeps
the parent zoom over the same footprint; a fully-solid parent clamps the
set's top zoom one rung (`shiftRectDown`), and the registry's existing
`zoomMax` vs `pageMaxZoom` split (castlevania, 2026-11-05) makes the viewer
overzoom the clamped rung — exactly what the live site renders. Holes the
parent shares still refuse, and the refusal now prints the measured pattern
(`holePattern` in lib/sweep: column / row / region) instead of a flat wrong
claim. Invariants untouched: absent=0 across the plan, verify, drift guard.

End to end on the branch: the hub add measured through the clamp, mirrored
z8..14 (821 tiles), reached ready, verify `expected=821 present=821
missing=0`, `VERIFY-EXTENT pinsOutside=0 total=320`, and the map renders in
the viewer with its pin layers populated.

## The map that ended at a void band: 142 pins over blank tiles (2026-11-17)

The user compared the local Hyrule viewer against mapgenie.io and found
tiles the mirror lacked — demonstrated with
`tiles.mapgenie.io/.../14/8173/8169.jpg` (11,324 B upstream, the local tree
had no such directory). The mirror was complete against its own plan
(64,495/64,495, `missing=0`) and the registry matched the live page's
declaration exactly (default-v2, tiles_max_zoom 17, max_zoom 18) — so the
defect was in the extent MEASUREMENT, not the download. Probes
(`src/probes/hyrule-*`) measured the truth: Hyrule's content is not one
convex block. Beyond the main block lies a band of the CDN's void filler
(one identical 417-byte tile), and beyond THAT band lie two more real
content clusters (Hyrule Castle interiors + Fire Temple east, another west),
with 142 of 7,956 pins sitting on them. measure's centre-line boundary and
its 1-ring/8-round leak check cannot see past a void band, so the rect
ended at the main block and the strips were never planned.

The fix composes two uses of the only reliable content signal -- the site's
own pins (`d3e6be7`): measure extends the walked rect to the pin bbox
(`pinCandidateRect`, lib/extent.mjs) before its interior sweep, and the
hub's add pipeline auto-runs `extend-rect` + a resumable mirror delta when
the built payload shows pins outside the rect (also covering the measured
0-pins transient). Verified end to end by re-adding Hyrule through the hub:
the auto-extension fired on the payload's 142 outside pins, the delta
mirror fetched the strips, and VERIFY-EXTENT went to pinsOutside=0.

## The dots and the temple sliver: the site's marker contract moved (2026-11-17)

Hours after the void-band fix, the user reported two follow-ups on the same
map: pins rendered as dots (even after hard reload) and the Fire/Lightning
Temple floor plans were still cut on their right edges.

**The dots**: the page no longer carries any `media.mapgenie.io/.../markers/`
URL — the sprite moved to a same-origin path advertised in a page field,
`"marker_sprite_url":"/images/games/<game>/markers@2x.png?v=4"`, and the
frame map is embedded in the page. scrape.mjs's extractor NULLed, fetch-data
skipped the sheet ("no marker sprite URL in the page"), and every pin fell
back to dots. The extractor now recognizes the new field (base = the sprite
URL minus its filename; the same-origin fetch 302s to the media asset, whose
markers.json still speaks the OLD frame contract — width/height/x/y/
pixelRatio — so the viewer needs no changes). fetch-data re-run restored the
pair (7,080 B + 68,241 B, served 200).

**The temple sliver**: extend-rect's candidate is pin-bounded, and the
temple floor strips have no pins at their far edges — dense probing
(`src/probes/hyrule-beyond-rect.mjs`, every column x every 2nd row) measured
real content to z17 x65412 east and x65129 west (a dense border band) while
the pin candidate ended at 65406/65161. extend-rect grew a `--pad=N` flag
(candidate = pins + N on every side; the edge walk still stops at the first
partially-served edge, so an oversized pad is self-limiting). `--pad=40`
extended Hyrule to x65121..65446 y65052..65486; the delta mirror fetched the
strips and `mirror --verify` reports 189,577/189,577, `pinsOutside=0`.

## The marker window: transient site degradation, caught durably (2026-11-20)

Two days after the marker fixes, the 4 phantom-blade-zero maps' marker
fetches failed again — 0/2 files saved, `errors.log` carrying all four
warnings with timestamps (the durable-logging wiring's first production
catch). Diagnosis two hours later: the live PBZ page carries everything
(both fields, manifest 200, markers.json 200/3,391 B through the base) —
the 16:38 failures were a transient degraded-site window, not a code
defect. Re-running fetch-data restored all four pairs; no new warnings.

Two durable facts: (1) marker acquisition is window-sensitive — a degraded
window fails the pair LOUDLY now (errors.log, per map) and a re-run
restores it, where the pre-warning pipeline failed silently; (2) the hub's
second silent death the same day left NO uncaughtException/unhandled-
Rejection entry — with the async-crash handlers shipped (be607d8),
in-process crashes name themselves, so this death was EXTERNAL (taskkill /
closed terminal / system). Watch: if it recurs without an errors.log entry,
it is environmental, not ours.

## The map with no pins: string coordinates filtered out every location (2026-11-28)

**Severity: silent extent corruption.** Every `measure.mjs` run for
grand-theft-auto-6/leonida (map 1100, released 2026-11-19) logged
`content markers: 0 pins fetched from the map-data API` while the same
endpoint, hit standalone seconds earlier, answered **4,061 locations**.
Three candidate misdiagnoses went by first: the proxy's 701 (no — direct
was verified), a transient empty-answer window like crimson-forest's
(the API even answers 4061 mid-measure), and a per-edge cache (six rapid
standalone calls all 4061, and page-then-API in one process reproduced
nothing).

### Root cause

The response was never empty — it was the wrong TYPE. GTA 6's API serves
`longitude`/`latitude` as **strings** (`"latitude":"0.6322..."`) where every
older map serves numbers, and `measure.mjs`'s `pinsFromApi` filtered with
`Number.isFinite(l?.longitude)` on the raw value — false for every pin, so
`pins=[]` and the "0 pins" log line told the truth about a filter, not the
API. With the pin bound lost, `finishRect` skipped the pin-driven extent
(`pinLatLngs?.length` gate) and the rect came from void-walk + leak ring
only — for a GTA-scale map with pins reaching past every walked edge, a
systematically under-measured mirror.

### Fix

The coercion moved to a pure helper, `pinLatLngs()` in `src/lib/extent.mjs`
(coerce `Number()` first, range-check second — and `== null` guards BEFORE
the coercion, because `Number(null)` is `0`, not NaN: a null coordinate must
drop, not become a pin on the equator; the test caught exactly that
regression in the first draft). `pinsFromApi` calls it; fetch-data already
coerced via `parseFloat`. Pinned in `test/extent.test.mjs`: the measured
GTA 6 string shape, the numeric shape, junk/nulls dropping. With the fix,
measure fetches 4,061 pins and the pin-driven extent fires
(`x32561..32718 → x32557..32722, 4061 pins + pad 4`).

## The sweep that died at 95%: the body read has no retry (2026-11-28)

`measure.mjs`'s night-v3 interior died at 25878/27239 with pmap surfacing
`terminated` (undici's mid-body termination). The CDN throttle was the
context (interior throughput 82/s -> 13/s across the run) but the defect was
ours: `resilientFetch`/`fetchWithRetry` bound CONNECT + STATUS with timeouts
and bounded retries, yet the BODY read runs in the caller --
`measure.getTile`'s `r.arrayBuffer()` had no retry, and a terminated body
cannot resume, so one dropped stream killed a 40-minute sweep. (The mirror
was already tolerant: `downloadPlan` traps per-tile throws into the
`failures` list and a re-run resumes -- measure's batch semantics are
exit-on-error, which is right for a boundary sweep but needed the body
covered.)

Fix: `getTile` retries the WHOLE request up to 3 attempts with 1s/2s
backoff on any error except 403 (definitive absence breaks early) and 701
(WAF exit). Same shape as the mirror's per-tile retry, one level up.
