import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { outPath } from './paths.mjs';

// The map registry: every offline map and its measured facts.
//
// This file is the ONLY way a map enters the archive. There is no discovery at
// runtime; each entry's extent was measured exhaustively against the live site
// (ring expansion -- a sampled probe once shipped a map that was 87% wrong).
// `node measure.mjs <page-url>` measures a new map and prints a ready-to-paste
// entry, but the paste is a deliberate, human act.
//
// Key = `<game>/<map-slug>`, which is also the on-disk namespace under out/.

export const MAPS = {
  'hollow-knight/hallownest': {
    id: 725,
    game: 'hollow-knight',
    slug: 'hallownest',
    title: 'Hallownest',
    pageUrl: 'https://mapgenie.io/hollow-knight/maps/hallownest',
    // Tiles live at TILES_CDN + tilePath + '/<set>/<z>/<segA>/<segB>.jpg'.
    // The segment order is PER MAP and comes from the site's own URL template
    // (its mapConfig.tile_sets[].pattern): most maps key {z}/{y}/{x}, but some
    // (assassins-creed-freedom-cry/caribbean-sea) key {z}/{x}/{y}. `axis`
    // records which ('yx' is the default when absent) -- we never compute
    // tile coords from lat/lng, and a mirror built with the wrong axis is the
    // whole map transposed (knowledge/bugs-and-fixes.md).
    tilePath: 'hollow-knight/hallownest',
    tileSets: ['titles-v1', 'clean-v1'],
    zoomMin: 8,
    zoomMax: 14,
    // Lowest zoom whose real CONTENT fills a typical viewport. The rect is
    // mostly void padding at low zoom, so zoomMin alone would render the map
    // as a stamp in a sea of black. Measured per map (see knowledge/viewer.md).
    zUsable: 12,
    // True tile extent at zoomMax: ring expansion found the 403 boundary
    // (x8128..8191, y8131..8189), then the void-edge trim (lib/rect.mjs,
    // BACKLOG 5) cut the uniform blank margin to the content bbox -- the
    // boundary walk proved presence, the trim proves content. Lower zooms are
    // this rect right-shifted.
    rect: { minX: 8144, maxX: 8176, minY: 8149, maxY: 8169 },
  },
};

// Locally added maps (written by the hub's Add action). Machine state, not source.
// Exported so the regeneration tool writes the exact file this module merges.
export const GENERATED = path.join(path.dirname(fileURLToPath(import.meta.url)), 'maps.generated.json');
if (existsSync(GENERATED)) {
  try {
    Object.assign(MAPS, JSON.parse(readFileSync(GENERATED, 'utf8')));
  } catch (e) {
    // A corrupt file here would silently unregister every hub-added map (the
    // next Download re-runs the seed spiral); the existsSync guard means this
    // line only fires when the file really exists, never on a fresh clone.
    console.warn(`WARNING: ${GENERATED} is unreadable (${e.message}) -- hub-added maps are unregistered; rebuild it with: node src/pipeline/regenerate-registry.mjs`);
  }
}

export const DEFAULT_MAP = 'hollow-knight/hallownest';

export function getMap(key = DEFAULT_MAP) {
  const m = MAPS[key];
  if (!m) {
    throw new Error(`unknown map '${key}' -- registered maps: ${Object.keys(MAPS).join(', ')}`);
  }
  return { key, ...m };
}

export const allMaps = () => Object.keys(MAPS).map(getMap);

// Canonical on-disk layout, so no script invents its own path. Tiles keep
// their CDN-shaped layout (out/tiles/<tilePath>/...) because `remote` doubles
// as the on-disk relative path for the download plan.
export const dataDir = (m) => outPath('data', m.game, m.slug);
export const overlayDir = (m) => outPath('viewer', 'maps', m.game, m.slug);
export const mediaDir = (m) => outPath('media', m.game, m.slug);
export const manifestPath = (m) => outPath('manifests', m.game, m.slug + '.json');
