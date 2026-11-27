# Tile pipeline

How a registered map's tiles get from a CDN onto local disk, and how that is
verified. Hallownest's plan is 1,930 JPEGs since the void-edge trim (the disk
holds a superset from the pre-trim era — trimming shrinks the plan, it never
deletes files).

---

## The shape

```
buildPlan(map)   →  {set, z, x, y, remote} jobs  (pure function, no network)
downloadPlan()   →  concurrent fetch, atomic .part → rename, size-aware resume
verifyDisk()     →  complete-JPEG + manifest-size check, exit non-zero on mismatch
```

All three live in `src/lib/tiles.mjs`. `src/pipeline/mirror.mjs` is a thin, map-keyed CLI over
them: `node src/pipeline/mirror.mjs [key...] [--verify]`, with no keys meaning every
registered map (`src/lib/maps.mjs`).

---

## Planning

`buildPlan(map)` is a **pure function** of one registry entry (`src/lib/maps.mjs`) —
no probing, no heuristics, no network. Given the map's `tileSets`, `zoomMin`,
`zoomMax` and `rect` it enumerates every tile:

```js
for each set in map.tileSets:
  for z in map.zoomMin..map.zoomMax:
    shift = map.zoomMax - z
    x0 = map.rect.minX >> shift;  x1 = map.rect.maxX >> shift
    y0 = map.rect.minY >> shift;  y1 = map.rect.maxY >> shift
    for y in y0..y1:
      for x in x0..x1:
        emit { set, z, x, y, remote: `${map.tilePath}/${set}/${z}/${y}/${x}.jpg` }
```

Note `shift = map.zoomMax - z`, **not** `2^(map.zoomMax - z)`. Using the latter
as a bit-shift amount double-shifts and silently probes empty space — that bug
cost a full diagnostic cycle
([bugs-and-fixes.md](bugs-and-fixes.md#4-two-bugs-in-my-own-test-scripts)).

Each job's `remote` string is both the CDN path and the on-disk path under
`out/tiles/` — `downloadPlan(outDir, jobs)` writes to `path.join(outDir,
job.remote)`, so the mirrored tree mirrors the CDN's own layout.

Result: **965 tiles per layer × 2 layers = 1,930** (the trimmed 33×21 content
bbox at z14; the pre-trim padded rect planned 5,077 per layer — 70% of it void).

---

## Downloading

`downloadPlan(outDir, jobs, { concurrency = CONCURRENCY })` — the default (16)
lives in `src/lib/config.mjs`, measured at ~1.6 s/tile, latency-bound, with no
throttling observed at 1..24.

- Bounded concurrency via `pmap()` from `src/lib/http.mjs`
- Retries on network errors and 5xx only
- **403 is terminal and means "absent"**, not failure
- A 200 must be a real JPEG — the frame must be complete (`FF D8` at the front
  **and** `FF D9` at the back), and anything else is recorded as a failure,
  never written to disk
- A tile already on disk is skipped only if it is a **complete** JPEG: the
  resume gate (`onDiskComplete`) reads the 2-byte head and 2-byte tail, so a
  truncated file is refetched instead of trusted forever
- When the manifest records a size for the tile, the gate also requires the
  stat size to match — a **complete-but-wrong-size** JPEG (same frame markers,
  different bytes) is refetched and atomically replaced, not trusted

That 403 point is the single most important detail about this CDN. It is
S3-backed, so a key that does not exist returns `403 AccessDenied` rather than
`404`. Retrying wastes time; treating it as fatal aborts a perfectly good run.
In-coverage tiles all return `200` with a JPEG.

**But a 403 is a claim about the key, not about the requester.** The same
status means "wrong path" as readily as "blocked", so never conclude a block
from a 403 alone — check the URL the site itself uses. This is exactly how the
marker sprite fetch was broken: the path was constructed by hand and carried
no version segment, so onimusha returned 403 for a key that does not exist
while hollow-knight returned 200. See
[bugs-and-fixes.md](bugs-and-fixes.md#the-403-that-was-a-wrong-path-not-a-block).

### Atomic writes

```js
await writeFile(`${dest}.part`, buf);
await rename(`${dest}.part`, dest);
```

An interrupted run leaves `.part` files, never truncated `.jpg`s. Combined with
the completeness check above, this makes the download **fully resumable** —
re-running after an interruption only fetches what is missing or damaged.

### Result reporting

```
download: saved=3 skipped=1927 (re-verified=1927 refetched=3) absent(403)=0 failed=0
bytes: 0.0 MB
```

`saved + skipped` should equal the plan size; `re-verified`/`refetched` are the
same numbers in resume vocabulary — what a retry re-checked for free versus what
it had to download again. `absent` counts in-coverage keys the CDN
answered 403 for; a non-zero value there means the rect is wrong.

**A run that takes 0 seconds and reports all zeros is a crash, not an empty
result.** `pmap()` traps a per-item throw into `{__error}` so one bad tile
cannot kill a batch, so `downloadPlan()` reads the results array back and
records any `{__error}` as a failure. If every counter is zero, the error is
being discarded somewhere else.

---

## Verification

`verifyDisk(outDir, jobs, { sizes })` — a tile counts as present only when it
is a complete JPEG **and** its byte count matches the manifest's recorded size
(when one exists). Size mismatches are a third bucket, `sizeMismatch`,
deliberately separate from `corrupt`: corrupt means disk rot or a torn write;
sizeMismatch means the file was *replaced* — the operator response differs.

```
verify: 1930/1930 tiles present (100.0%)
on disk: 12.3 MB
```

`src/pipeline/mirror.mjs --verify [key...]` **exits non-zero** on any mismatch. This is
deliberate: a mirror tool that can report success on a partial mirror is worse
than no tool.

Every run — download or verify-only — also writes a **manifest** (atomically,
via `src/lib/atomic.mjs`) at `out/manifests/<game>/<slug>.json`: expected vs
present counts, the first 20 missing paths, the registry facts the plan came
from (map id, page URL, rect, tile sets), and `sizes`, one byte count per
present-and-whole tile. The manifest merge keeps a previous size for a tile
that failed its repair, so the mismatch survives to the next run instead of
being silently accepted. A manifest without `sizes` (from before this existed)
means no size checks that run, and is logged as such — never an error.

After a download (not on `--verify`), `src/pipeline/mirror.mjs` re-fetches the live page and
checks it still mentions the map slug — a cheap "is the site still the one we
mirrored" tripwire, non-fatal if the fetch itself fails.

This check is genuinely exhaustive — it compares against the full plan, so unlike the
sampled probes that caused the extent bug (see
[bugs-and-fixes.md](bugs-and-fixes.md#1-the-tile-extent-was-87-wrong)) it cannot miss a
gap.

---

## Void padding vs real imagery

Most tiles inside the rect are **not** map imagery. They are uniform void padding.

| zoom | in rect | non-blank | blank |
|------|---------|-----------|-------|
| z8   | 1       | 1         | 0     |
| z9   | 4       | 4         | 0     |
| z10  | 16      | 5         | 11    |
| z11  | 64      | 15        | 49    |
| z12  | 256     | 41        | 215   |
| z13  | 960     | 126       | 834   |
| z14  | 3776    | 434       | 3342  |

Blank tiles are exactly **2401 bytes**. Verified by `audit-blank-classifier.mjs` that all
3,342 such tiles in `titles-v1` (and 3,347 in `clean-v1`) share a **single md5** —
`1d38d22441fdf7c52e8033ec5f8b933a`. So the size test is sound and none of them is real
imagery misjudged.

That md5 is identical on the **live CDN**, which is how "our blanks are the site's own
padding, not failed downloads" was established rather than assumed.

The table above is the *pre-trim* padded rect. Since the BACKLOG-5 void-edge trim
(`src/lib/rect.mjs`, 2026-10-24) the registry rect **is** the content bbox — z14 is now
693 tiles of which 434 (63%) are real imagery — and `src/pipeline/measure.mjs` refuses a rect that
touches a world edge, the failure mode that padded caribbean-sea to 70% void.

### The content blob

The real imagery is a connected blob centred in the rect:

```
z13 content map (# = real imagery, . = void padding)
................................      ← 8 blank rows above
................................
................................
................................
................................
................................
................................
............##....##............
..........######.####...........
..........############..........
........##############..........
........##############..........
.........###############........
........#################.......
........################........
........###############.........
..............####..............
................#####...........
................................      ← 9 blank rows below
................................
................................
................................
................................
................................
................................
................................
................................
................................

real=126  blank=834  missing=0  isolated=0
```

Content occupies **rows 9–19** of a 32×30 grid (columns 8–23). **100% of real tiles are
adjacent to another real tile** — the content is one solid region with no interior holes.
That is what distinguishes "the site has voids" from "our download has holes".

---

## Pin images: WebP conversion (BACKLOG 6)

Tiles are not the only mirrored bytes. `src/pipeline/fetch-pin-images.mjs` mirrors each
map's pin images to `out/media/<game>/<slug>/<id>.<ext>`; they are almost
entirely PNG and were 30–49 MB per downloaded map — roughly a third of the
whole archive, and the one measured win in the compression proposal.
`src/pipeline/optimize-images.mjs` re-encodes them to `<id>.webp` at **quality 80** through
`sharp` — the repo's single sanctioned dependency (`AGENTS.md`), pinned exact
in `package.json`. The planning half it runs on (`src/lib/images.mjs`: the
two-level walk and the targets / alreadyDone / webpSources split) is
deliberately dependency-free, so `test/optimize-images.test.mjs` can pin it
inside the sharp-free suite.

Two rules make the converter safe to run and re-run:

- **Round-trip before write.** The source's metadata is read, the webp is
  encoded, then the webp bytes are decoded back through sharp and must report
  the source's exact width and height. A mismatch or decode error counts the
  file failed, prints it to stderr, and leaves the source exactly as it was.
- **Delete only if smaller.** The webp is written atomically
  (`src/lib/atomic.mjs`) and the original removed only when the webp is strictly
  smaller (`--keep` disables deletion). A bigger webp is discarded and the
  original stays, re-examined on every later run — tiny images happen.

Re-runs are no-ops on writes and deletions: `.webp` sources are never
re-encoded, and a leftover original beside its `.webp` counts as alreadyDone
and both copies stay. That is also what makes the `src/pipeline/fetch-pin-images.mjs`
interplay harmless: a re-run re-downloads a converted pin's original
extension, which the next optimize pass re-converts. `src/pipeline/build-viewer-data.mjs`
prefers `<id>.webp` when it exists (`src/pipeline/build-viewer-data.mjs:40-43`), then the
original extension, then the CDN url.

Measured on the first full run: 302 of 302 pin images converted, 0 kept as-is
because WebP was not smaller, 0 already WebP, 0 failed — archive media
132.7 MB → ~55.9 MB. Tiles (already JPEG at ~3 KB) and the sub-1 MB JSON
payloads are untouched on purpose: lossy WebP on the tiles would break the
mirror's resumability for a 10–30% win, and gzip on the JSON is pointless.

---

## `points outside mirrored extent` — the INVESTIGATE warning (2026-11-05)

The build's sanity check (`src/pipeline/build-viewer-data.mjs:60-73`) tests
every pin against the registry rect and prints
`points outside mirrored extent: N <-- INVESTIGATE`
(`src/pipeline/build-viewer-data.mjs:219`) when any lands beyond it. This
entry records the one time it fired with a large N, so the next reader finds
it from the log line instead of re-deriving it: pins can legitimately fall
outside the mirror, and the warning is a surface for investigation, not a
defect flag.

**Why it can happen.** The registry rect is deliberately the **intersection**
of the per-set void-trimmed rects (`src/pipeline/measure.mjs:228-238` — a
union would widen the plan into space some set 403s) and `buildPlan` applies
that one shared rect to every tile set (`src/lib/tiles.mjs:25-39`), because
the mirror demands `absent(403)=0` across the whole plan
([result reporting](#result-reporting)). The site itself pads its tile space
far wider — its own `tile_set` bounds at z14 are x/y 8128..8191
(`page-map-data.json`) — and its pin coordinates reach past the shared cut
onto that padded ground.

**The recorded instance: `onimusha-way-of-the-sword/eastern-tokyo`,
2026-11-05.** Rect `{x 8137..8177, y 8146..8173}`; **81 of 1,185 pins
outside** — north (y < minY) 39, south (y > maxY+1) 42, left/right 0, no
multi-edge corners; up to **2.56 tiles** past the boundary (histogram, floor
tiles beyond it: 0→48, 1→29, 2→4). x stayed fully inside
(8143.27..8172.38); only the y-edges reach. The pins are the map's ordinary
mix across 31 distinct group/category pairs — Materials 27, Items 14,
Collectibles 11, Story/Chance Encounter: Clue 8, Enemies 7 (Rift 4,
Encounter 2, Boss 1), Offerings 7, Misc./Breakable 4, Traversal/Ladder 3 —
no single-category anomaly. The game's sibling maps measured 0 outside
(kiyomizu-dera-temple 0/90, kyoto-imperial-palace 0/25).

**Verdict: an expected consequence of the intersection, not a bug and not
stale data.** The evidence:

- **Not a rect/build bug.** The on-disk z14 mirror matches the plan
  tile-for-tile (1,148 = 41×28 tiles in each of the map's 3 sets), and every
  stored x,y reproduces from its own lat/lng under the documented
  web-mercator formula (`src/lib/overlay.mjs:10-16`) with max error
  0.0000000000 over all 1,185 points — these are the site's own API pins,
  faithfully converted.
- **Not stale site data.** The pins were fetched fresh from the API, sit in
  thin bands along both y-edges, and the site's own padded bounds
  (8128..8191) cover their extent comfortably.
- **The intersection is doing real work on this map.** `purified-v2`'s
  content starts at x8140 (void at 8137–8139, inside the plan) while the
  other two sets have content at 8137, so the per-set rects differ here and
  a union would ship rows `purified-v2` never covered — the clean-v1/
  titles-v1 case the `measure.mjs` comment documents.

**The only consequence:** those 81 pins render over ground that was never
mirrored (the viewer has no pin clipping), which is what the INVESTIGATE
flag exists to surface.

**Not derivable offline:** which set is the binding one at each y-edge
(tiles beyond the plan were never fetched and the measure walk was not
logged), and whether the live CDN now serves tiles in the pin band — a
re-measure would detect drift, and per the doctrine under
[Adding another map](#adding-another-map) the registry rect is not widened
on one run's say-so.

---

## The served zoom ladder: `tiles_max_zoom` vs declared `max_zoom` (2026-11-05)

A map page's `tile_sets[]` entry declares `min_zoom`/`max_zoom`, but those are
**UI declarations** — the CDN serves what it serves. Observed live on
`castlevania-belmonts-curse/streets-of-paris` (map 1052): the page declared
`max_zoom: 15` while a sibling field, **`tiles_max_zoom: 14`**, named the real
top, and a per-zoom `bounds` block listed the content bbox for exactly the
served zooms 8..14. Every z15 tile answers 403 (S3 AccessDenied) — measured
HEAD pair through the proxy:

```
streets-paris_v3/15/16299/16324.jpg -> HTTP/1.1 403 Forbidden
streets-paris_v3/14/8149/8162.jpg   -> HTTP/1.1 200 OK   (the tile the live site fetches)
```

`measure.mjs` probed its seed spiral at the declared 15 and refused a map
whose content sits exactly where the site fetches it: 32 rings, ~4,600 HEADs,
`no seed found`. Since the measure failed, the map never registered and every
hub retry re-ran the same doomed spiral.

The rule since `bb6122a`: **neither page field is trusted — the ladder is
measured.** `src/lib/zooms.mjs` (pinned by `test/zooms.test.mjs` with
injected probes):

- `zoomCandidates(set)` builds a hint-priority candidate list —
  `tiles_max_zoom` first, then the largest `bounds` key, then `max_zoom`;
  the bottom candidate is `min_zoom` vs the smallest bounds key, whichever
  is lower.
- The served top is probed hint-first (seed tile + 3 quick rings per
  candidate — ~1 HEAD on the happy path), with the full 32-ring spiral as
  the far-off-content fallback.
- The rungs below the found top are measured one HEAD at a time through the
  found tile's ancestors, probing PAST the first miss: misses that reach the
  bottom are the pyramid's true bottom, but a served rung below a miss is a
  **mid-pyramid hole** and the map is refused (the registry cannot plan a
  holey pyramid).
- Per-set measured ranges are **intersected** into the registry's one
  `zoomMin`/`zoomMax` — the same rule as the rect — and a disjoint result
  refuses.
- `sweep.mjs` `pageTileSets` normalizes with the same hints; its walk probes
  remain the verification (an unserved top refuses, never guesses).

The pyramid-parent assumption ("the ancestor of a served tile is served") is
load-bearing for the walk-down and holds *within* the served pyramid — the
z15 case is exactly why it must not be extended above the found top, which is
why the top is probed, never derived.

---

## The top-rung seam: interior holes that are not content shape (2026-11-16)

The interior-hole refusal assumed any 403 inside the rect means the content
is not a solid rectangle. `phantom-blade-zero/crimson-forest` (map 1066)
broke that assumption: the declared z15 rect (67×33) sweeps with exactly 33
holes, **all in one column** (`x=16319`, the full declared height), while
z14 over the same footprint is **578/578 present**
([`src/probes/crimson-forest-holes.mjs`](../src/probes/crimson-forest-holes.mjs)).
A tile-generation seam in the CDN's top rung — the site's own viewer lives
with the same blank column — not content shape. Three hub retries re-ran the
same doomed measure, because a refused map never registers.

The fix is a **one-rung clamp** in `measure.mjs`'s `finishRect` (commit
`c1fe154`): when the interior sweep finds holes, the parent zoom over the
same footprint (`shiftRectDown`) is swept, and only a fully-solid parent
clamps the set's top zoom to it — the proof is the parent sweep, never the
hole pattern's shape. The registry already models served-top vs
page-declared-top (`zoomMax` vs `pageMaxZoom`, the maxNativeZoom pattern —
see the served-zoom-ladder section above), so the clamped entry loses the
broken rung's detail and the viewer overzooms it, which is what the live
site renders anyway. Holes the parent shares still refuse, and the refusal
now prints the measured hole pattern (`holePattern` in `lib/sweep.mjs`:
`column` / `row` / `region`) instead of a flat wrong claim about content
shape.

Invariants that survive the clamp untouched: the mirror still demands
`absent(403)=0` across the whole plan (it plans zMin..zoomMax and the
clamped rung is simply below zoomMax), the drift guard still compares
rect+`zUsable` against the registry, and `zUsable`'s census runs over the
clamped range (the holed rung was never censused).

---

## The void-band miss: pins-driven extent expansion (2026-11-17)

The interior-hole refusal and the top-rung clamp both assume the walked
rect boundary is where content ends. Hyrule (map 536) broke that too: its
content is NOT one convex block — the main Surface/Depths/Sky block, then
a band of void filler (the CDN's 417-byte padding tile), then MORE real
content further out (Hyrule Castle interiors, Fire Temple, the decorative
border strips), then void again, then the CDN stops serving. measure's
boundary detection — one centre line per edge, plus a leak check that
probes exactly one ring (up to 8 rounds) — saw void at the ring, stopped,
and the strips 5+ tiles further out were never planned. The add shipped
ready with `VERIFY-EXTENT pinsOutside=142` in its logs and those regions
blank; the live site rendered them.

Two composed fixes, one signal (the pins are the only content marker the
site gives us directly):

- **At measurement time** (`measure.mjs finishRect`, commit `d3e6be7`):
  before the interior sweep, the rect extends to the pin bounding box —
  `pinCandidateRect` in lib/extent.mjs, extend-rect's exact candidate
  formula (rect ∪ pin bbox + pad; the east/south bounds keep the shipped
  `max(rectEdge + 1, maxPin) - 1 + pad` quirk verbatim, parity pinned
  against the measured Hyrule numbers in test/extent.test.mjs). The
  sweep's 403-refuse keeps the solid-rect guarantee: a truly absent tile
  inside the candidate refuses the measurement, which is the same
  assurance extend-rect's full-edge acceptance provides. The 1-ring leak
  check stays — it catches adjacent unpinned leaks cheaply.
- **At add time** (`serve.mjs addMap`, same commit): after the payload
  builds, one local read counts payload points outside the payload rect
  (`countPointsOutside`). Any outside pin runs the sanctioned extension
  in-band: `extend-rect.mjs <key>` (registry write only when all four
  edges serve, refusals log and complete the add), then the resumable
  mirror delta, then a payload rebuild. Once per add. This is the safety
  net for maps registered before the measure fix and for the measured
  map-data 0-pins transient (crimson-forest: 320 pins arrived only after
  measure had run with 0).

The probes that measured the miss are committed under `src/probes/`
(hyrule-edge-probe, hyrule-outside-bbox, hyrule-strip-extent): 250/250
perimeter tiles were the same void file, 38 of 462 bbox samples were real
content, and the strip's true z14 extent was x8142..8176 against a
mirrored x8151..8168.

The expansion is bounded: `expansionWithinCap` (lib/extent.mjs) skips it
when the pin bbox reaches more than 160 tiles beyond the walked rect on
any side — a stray far-off site pin would otherwise balloon the sweep into
hours of probing and a 403 refusal. Skipped expansions fall back to the
hub's add-time auto-extension, which fails soft; the legit pin reach
measured in the wild tops out around 60 tiles (Hyrule).

---

## Adding another map

A map enters the archive by getting a **registry entry** in `src/lib/maps.mjs` —
`id`, `game`, `slug`, `title`, `pageUrl`, `tilePath`, `tileSets`,
`zoomMin`/`zoomMax`, `zUsable`, `rect`. Nothing else changes: the scripts take
the key, and every `out/` path follows from it. Every number in the entry is
measured against the live site, never defaulted.

1. `node src/pipeline/list-maps.mjs` — **what the site actually publishes**. Fetches the
   sitemap and prints one line per game with its map slugs — 779 maps across
   263 games when measured, 2026-10. Check here before believing anything else
   about what exists: a web search said mapgenie.io published a separate
   Godhome map, and measurement said no —
   `https://mapgenie.io/hollow-knight/maps/godhome` is 404, the sitemap's
   2,384 `<loc>` entries contain zero "godhome" mentions, and hallownest is
   hollow-knight's only map. Godhome is a region *inside* map 725, already
   covered by the archive.
2. `node src/pipeline/measure.mjs <page-url>` — measures one map exhaustively and prints a
   ready-to-paste registry entry. It scrapes `window.mapData` from the page
   (`src/lib/scrape.mjs`) for the map id, the tile-set patterns and the start
   coordinate, ring-expands each tile set's extent at max zoom from that seed,
   **trims each set's uniformly-void edges** (modal-md5, `src/lib/rect.mjs` — the
   CDN serves blank tiles wherever it serves anything, so presence alone pads
   the rect), and takes the **intersection** of the per-set trimmed rects —
   the registry carries one rect for every set, and the mirror demands
   `absent=0` across the whole plan — refusing outright if the rects are
   disjoint, the intersection contains interior 403 holes that the parent zoom
   shares too (a solid parent instead clamps the top rung — see the top-rung
   seam section above), or the rect touches
   a world edge (a walk with no 403 boundary that void-walked to the grid
   corner). An md5 content census on the first tile set picks `zUsable`, the
   lowest zoom whose real content fills a 1280×640 viewport. It never edits
   `src/lib/maps.mjs` — the paste is a deliberate, human act; there is no
   discovery at runtime. `--drift-ok` exists only for the trim transition: it
   continues past the drift refusal while the registry still carries a
   pre-trim rect, and prints the entry for pasting.
3. Paste the printed entry into `src/lib/maps.mjs`.
4. `node src/pipeline/mirror.mjs <key>`, then `node src/pipeline/mirror.mjs <key> --verify`; then
   `node src/pipeline/fetch-data.mjs <key>` and `node src/pipeline/build-viewer-data.mjs <key>` for the
   overlay half.

The measurement keeps the doctrine the hand-measured days established:

- **Exhaustive, not sampled.** Ring expansion from a seed tile; a
  one-tile-wide ring that comes back entirely 403 is a true boundary. A
  sampled probe once shipped Hallownest 87% wrong
  ([lessons.md](lessons.md#a-sampled-probe-cannot-establish-a-boundary)).
- **403 is "absent"** and is never retried; a 200 must be a real JPEG;
  anything else is fatal — counting a weird status as absent could forge a
  false boundary.
- **The rect stays conservative.** Re-measuring a registered map is
  cross-checked against its entry, and when the live 403 boundary no longer
  matches, src/pipeline/measure.mjs prints a labelled `UPSTREAM DRIFT:` block and exits 1
  rather than hand over a pasteable entry that launders the drift. The
  registry rect itself stays the largest **stably** solid rectangle across all
  sets even when a later run measures a wider one — a rect widened to match
  one flappy run would break `mirror --verify` (`absent=0`) whenever the CDN
  flips back. The full episode is the void-margin drift at the Hallownest
  z14 y-edges
  ([bugs-and-fixes.md](bugs-and-fixes.md#void-margin-drift-at-the-hallownest-z14-y-edges-2026-10-08--observation)).

On Windows, an `Assertion failed: UV_HANDLE_CLOSING` line sometimes prints
after src/pipeline/measure.mjs refuses (a 404/701 exit) — a libuv artifact of `process.exit`
with open keep-alive sockets, arriving after the real message. Not a defect.

### When the site refuses: the 701 fallback

On 2026-10 the main site spent at least a day returning **HTTP 701 to every
non-browser client** — Node's `fetch` and `curl` alike, whatever headers they
sent — while `tiles.mapgenie.io` and `media.mapgenie.io` kept answering 200.
(The code comment in `src/pipeline/fetch-data.mjs` attributes it to the site's WAF filtering
non-browser TLS fingerprints; what is recorded here is the observed behaviour.)
The next day direct fetches worked again.

`src/pipeline/fetch-data.mjs` detects the 701 and exits with instructions: open the map page
and `https://mapgenie.io/api/v1/maps/<id>/data` in a real browser, save them
(page as "Webpage, HTML only", API response as `.json`), and re-run:

```
node src/pipeline/fetch-data.mjs <map-key> --page saved.html --api saved.json
```

The saved page goes through the same `src/lib/scrape.mjs` brace-scan parser as a
fetched one, so the archive ends up identical either way.
