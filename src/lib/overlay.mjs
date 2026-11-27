// Convert region GeoJSON + pins from the API into the viewer's coordinate space.
//
// The API's coordinates are literal lng/lat degrees (verified against the live
// MapLibre instance), so the standard web-mercator formulas apply unchanged.
// We pre-convert everything to zoomMax tile units once, at build time, so the
// viewer does no projection maths at runtime.
import { readFile } from 'node:fs/promises';

/** lng/lat -> fractional tile coords at the given zoom. */
export function lngLatToTile(lng, lat, z = 14) {
  // Mercator is undefined at the poles and no game map reaches them; unclamped
  // |lat| = 90 made y +Infinity (JSON.stringify then wrote null) or a wild
  // out-of-range value at +90.
  lat = Math.max(-89.999999, Math.min(89.999999, lat));
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  return {
    x: ((lng + 180) / 360) * n,
    y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n,
  };
}

/** Read one ring (array of [lng,lat]) into tile-space points. */
function ringAt(zMax) {
  return (pts) => pts.map(([lng, lat]) => lngLatToTile(lng, lat, zMax));
}

/**
 * Build the legend + pin payloads the viewer consumes, in zoomMax tile units.
 * Region rings are polygon outlines (not fills) to match the site's own look.
 */
export async function buildOverlay(dataDir, zMax = 14) {
  const toTile = ringAt(zMax);
  const regions = JSON.parse(await readFile(`${dataDir}/regions.json`, 'utf8'));
  const pins = JSON.parse(await readFile(`${dataDir}/pins.json`, 'utf8'));

  const legend = regions
    .filter((r) => r.polygon)
    .map((r) => ({
      id: r.id,
      title: r.title,
      subtitle: r.subtitle,
      rings: r.polygon.map(toTile),
      // Region centroid, for the on-map label.
      center: centroid(r.polygon.flat(), zMax),
    }));

  const points = pins
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .map((p) => ({ ...lngLatToTile(p.lng, p.lat, zMax), ...p }));

  return { legend, points };
}

function centroid(flat, zMax) {
  if (!flat.length) return { x: 0, y: 0 };
  let sx = 0, sy = 0;
  for (const [lng, lat] of flat) {
    const t = lngLatToTile(lng, lat, zMax);
    sx += t.x;
    sy += t.y;
  }
  return { x: sx / flat.length, y: sy / flat.length };
}