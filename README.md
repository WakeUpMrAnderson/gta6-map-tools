# GTA 6 offline map — engine

The tooling that builds an **offline, single-game mirror of MapGenie's Grand
Theft Auto 6 interactive map** — tiles, guides (every location category with
descriptions), pin images and all — plus the viewer that reads the result.

This repository is **code only**. It ships no game content: map tiles,
location data and pin images are the property of MapGenie.io (Magic Lamp
Technologies Limited), an IGN Entertainment brand, with map artwork derived
from Rockstar's Grand Theft Auto VI. Running these tools fetches a personal
copy from the upstream site for **private offline use** — the content is not
licensed for redistribution, so the archive you build stays yours and stays
private.

A ready-to-run mirror for personal use lives elsewhere (private); this repo
is the engine so the same result can be reproduced from the source site.

## How it works

Everything is dependency-free Node (builtins + `src/lib/`), except `sharp`
(pinned exact; provisions WebP conversion for pin images — `npm install`
once). The archive lands under `out/` (relocatable via `settings.json`).

```bash
npm install                       # provisions pinned sharp only
node src/pipeline/measure.mjs https://mapgenie.io/grand-theft-auto-6/maps/leonida
#   -> paste the printed registry entry into src/lib/maps.generated.json
node src/pipeline/mirror.mjs grand-theft-auto-6/leonida       # tiles, resumable
node src/pipeline/fetch-data.mjs grand-theft-auto-6/leonida   # guides data
node src/pipeline/fetch-pin-images.mjs grand-theft-auto-6/leonida
node src/pipeline/optimize-images.mjs grand-theft-auto-6/leonida  # -> WebP
node src/pipeline/build-viewer-data.mjs grand-theft-auto-6/leonida
node src/pipeline/mirror.mjs --verify grand-theft-auto-6/leonida
```

Then open `out/viewer/index.html` — from disk (`file://`) or any static
server. Day and Night tile sets are layer toggles; the category sidebar IS
the site's guides list; clicking a pin opens its description and image.

## Single-game bundle

`node src/pipeline/build-bundle.mjs grand-theft-auto-6 [--dest <dir>]`
assembles a standalone, viewer-only distribution (no hub, no server code):
rewritten `index.html` that boots straight into Leonida, the overlay pair,
tiles, marker sprites and pin media — nothing else. The bundle is meant for
a **private** repository; see `knowledge/architecture.md` ("The single-game
bundle") for the contract and the verified rewrites.

## Notes from the mirror log

- grand-theft-auto-6 (map id 1100) serves `longitude`/`latitude` as
  **strings** on the map-data API — `src/lib/extent.mjs` `pinLatLngs()`
  coerces, or the pin-driven extent silently disables (documented in
  `knowledge/bugs-and-fixes.md`).
- Two tile sets: `day-v2` (z8..16) and `night-v3` (z8..16), both
  166×166 at z16 — the pin-driven extent matters at this scale.

## Tests

```bash
node --test test/*.test.mjs       # zero deps, ~45 s
```
