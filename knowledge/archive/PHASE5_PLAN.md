# Phase 5: Map Hub Dashboard — Implementation Plan

## Objective
Build a standalone management UI (`out/viewer/hub.html`) for the offline map archive with Apple-style dark mode design.

---

## Features

1. **Game Catalog View** — Grid/list of all 261 games with name + thumbnail image
2. **Search/Filter** — Real-time debounced search across game/map names
3. **Map Status** — Per-map: Not Added / Downloading / Verifying / Building / Ready / Error
4. **Actions** — Add / Remove / Re-add buttons per map
5. **Progress Bars** — Live progress for tile download, verification, overlay build
6. **Log Console** — Collapsible panel (hidden by default, toggleable) showing operation logs

---

## Architecture

| Component | Path | Purpose |
|-----------|------|---------|
| Hub page | `out/viewer/hub.html` | Main dashboard (vanilla JS, IIFE, works file:// + http://) |
| Catalog data | `out/viewer/catalog.json` | Generated from sitemap + saved pages |
| Server API | `serve.mjs` | Extended with REST + SSE endpoints |
| Build script | `build-catalog.mjs` | Generates catalog.json |

### API Endpoints (serve.mjs)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/catalog` | Returns catalog.json |
| GET | `/api/status` | Returns status of all maps |
| POST | `/api/maps/:key/add` | Spawn measure → mirror → build |
| POST | `/api/maps/:key/remove` | Delete `out/` data for map |
| POST | `/api/maps/:key/readd` | Remove then add |
| GET | `/api/logs/:key` | SSE stream for live progress |

---

## Apple Design Principles Applied

- **Dark mode only** — system color scheme, no light variant
- **Translucent materials** — `backdrop-filter: blur(20px) saturate(180%)` for panels
- **Critically damped springs** (damping 1.0) for all UI transitions
- **Interruptible animations** — CSS transitions only for non-gesture state
- **1:1 feedback** — buttons respond on pointer-down with scale(0.97)
- **Reduced motion support** — `@media (prefers-reduced-motion)` cross-fades
- **Typography** — system-ui, negative tracking on headings, comfortable leading
- **Spatial consistency** — panels slide from edges, anchored to triggers

---

## Implementation Steps

### Step 1: `build-catalog.mjs`
- Fetch sitemap.xml (handle HTTP 701 WAF fallback)
- Parse game/map list
- For each map, check `data/pages/<game>/<slug>.html` for thumbnail (og:image or first img)
- Check local `out/viewer/maps/<game>/<slug>/` for status
- Output `out/viewer/catalog.json`

### Step 2: Extend `serve.mjs`
- Add URL routing (stdlib only)
- Map status tracking in memory (Map<key, MapStatus>)
- Child process spawning for `measure.mjs`, `mirror.mjs`, `build-viewer-data.mjs`
- Pipe stdout/stderr to per-map log buffer
- SSE endpoint for live progress
- On add complete: regenerate `maps-index.json` and `catalog.json`

### Step 3: `out/viewer/hub.html`
- Single HTML file, no build step, no deps
- **Layout**: Header (title + log toggle), Search bar, Game grid, Log console (bottom, collapsible)
- **Game cards**: Thumbnail, game name, map list with status badges + progress bars + action buttons
- **Search**: Debounced (150ms), filters games + maps in real-time
- **Log console**: Toggle button (📋), hidden by default, auto-scroll, color-coded levels
- **State persistence**: localStorage (expanded games, log visibility, search query)
- **Apple styling**: CSS custom properties, backdrop-filter panels, spring-like transitions

### Step 4: Integration
- Add "Hub" link in viewer header (`#hubLink`)
- Add "Viewer" link in hub header
- Update `build-viewer-data.mjs` to regenerate catalog.json after build
- Update `maps-index.json` when maps added/removed

### Step 5: Knowledge docs
- `knowledge/viewer.md` — add hub section
- `knowledge/architecture.md` — document API + hub flow
- `README.md` — add hub quickstart

---

## File Changes Summary

| File | Change Type |
|------|-------------|
| `build-catalog.mjs` | New |
| `serve.mjs` | Extended (API + SSE) |
| `out/viewer/hub.html` | New |
| `out/viewer/catalog.json` | Generated |
| `build-viewer-data.mjs` | Modified (regenerate catalog) |
| `out/viewer/index.html` | Modified (hub link) |
| `knowledge/viewer.md` | Updated |
| `knowledge/architecture.md` | Updated |
| `README.md` | Updated |
| `PHASE5_REPORT.md` | Workflow deliverable |

---

## Testing

- `node --test test/coord-conversions.test.mjs` — existing tests still pass
- `node build-catalog.mjs` — generates valid catalog.json
- `node serve.mjs` — starts server, API routes respond
- Manual browser test: hub loads, search works, add/remove triggers progress, logs stream via SSE

---

## Risks & Mitigations

| Risk | Mitigation |
|------|------------|
| WAF blocks sitemap fetch | Fallback to saved `data/sitemap.xml` |
| Child process hangs | Timeout + kill, error status propagated |
| SSE doesn't work file:// | Only works via serve.mjs (documented) |
| Large catalog (261 games) | Virtualized list or pagination if needed |

---

## Estimated Effort

- Step 1: 1-2 hours
- Step 2: 2-3 hours
- Step 3: 3-4 hours
- Step 4: 1 hour
- Step 5: 1 hour
- **Total: ~8-11 hours**