// Extract `window.mapData = {...}` from a fetched map page.
//
// This blob holds the per-map UI facts the data API does not return: layer
// names, the groups/categories tree with sprite icon names, initial view.
// It is a JSON literal in the page source, so a brace scan with string
// awareness recovers it exactly -- no DOM, no headless browser.

export function extractMapData(html) {
  const at = html.indexOf('window.mapData');
  if (at < 0) throw new Error('no window.mapData in page');
  const start = html.indexOf('{', at);
  if (start < 0) throw new Error('window.mapData has no object literal');

  let depth = 0, inStr = false, quote = '';
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inStr = true;
      quote = c;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return JSON.parse(html.slice(start, i + 1));
    }
  }
  throw new Error('window.mapData object is unbalanced');
}

/** Fetch a map page (browser headers) and return its parsed window.mapData. */
export async function fetchMapData(pageUrl, fetchWithRetry) {
  const r = await fetchWithRetry(pageUrl);
  if (r.status !== 200) throw new Error(`page returned ${r.status}`);
  return extractMapData(await r.text());
}

/**
 * The base URL of the game's marker sprite assets, e.g.
 *   https://media.mapgenie.io/v2/assets/prod/games/onimusha-way-of-the-sword/markers/v38
 *
 * The version segment is per game and NOT optional: onimusha serves markers
 * only under /markers/v38/, while hollow-knight serves them under /markers/.
 * Guessing the path gets a 403 from S3, which is a missing key, not a block.
 * So read the real path out of the page instead of constructing it.
 *
 * Second form (2026-11-17, the dots-pins regression): the site moved the
 * sprite to a same-origin path advertised in a page field -- zelda-totk's
 * page carries `"marker_sprite_url":"/images/games/zelda-tears-of-the-kingdom/markers@2x.png?v=4"`
 * and no media.mapgenie.io markers URL at all, so the old regex NULLs and
 * fetch-data skipped the sheet (every pin rendered as a dot). The base is
 * the sprite URL minus its filename; the same-origin fetch then 302s to the
 * media asset, and the fetched markers.json still speaks the old frame
 * contract (width/height/x/y/pixelRatio -- verified 2026-11-17), so the
 * viewer needs no changes.
 */
export function extractMarkerBase(html) {
  const m = html.match(/(?:https?:)?\/\/media\.mapgenie\.io\/[^"'\s)]*?\/markers\/(?:v\d+\/)?/);
  if (m) return m[0].replace(/^\/\//, 'https://').replace(/\/+$/, '');
  const sprite = html.match(/"marker_sprite_url":"([^"]+)"/);
  if (!sprite) return null;
  // The sprite field is same-origin (/images/games/<game>/markers@2x.png?v=4)
  // and 302s to the media asset. The redirect target carries the per-game
  // version segment when one exists (onimusha v38, phantom-blade-zero v21,
  // zelda unversioned -- measured 2026-11-17), so the base stays same-origin
  // and fetch-data lets fetch follow the redirect: pre-resolving it produced
  // /markers/ without the version and 403'd for versioned games. The
  // captured value carries the page JSON's \/ escapes: strip the
  // backslashes (join('/') DOUBLED every slash -- the live "Failed to parse
  // URL" the first run hit, 2026-11-17).
  const spritePath = sprite[1].split('\\').join('');
  return `https://mapgenie.io${spritePath.replace(/\/[^/]*$/, '')}`;
}

/**
 * The icon-set manifest URL from the page (BACKLOG 14): an absolute
 * media.mapgenie.io URL carrying the atlas coordinates and the marker
 * frames of the site's NEW icon system -- the fallback source when the
 * legacy markers pair disappears. Escaped slashes unescaped; null when the
 * page carries none.
 */
export function extractIconManifestUrl(html) {
  const m = html.match(/"icon_manifest_url":"([^"]+)"/);
  if (!m) return null;
  const raw = m[1].split('\\').join('');
  return raw.startsWith('/') ? `https://media.mapgenie.io${raw}` : raw;
}

/**
 * Convert the NEW marker frame map (manifest.markers -- the page-embedded
 * blob and the icon-set manifest carry the same frames) into the old
 * markers.json contract the viewer consumes: {<slug>: {width, height, x,
 * y}} with coordinates divided by the frame's ratio (the @2x atlas draws
 * every frame at double size; the viewer draws at raw size and reads no
 * pixelRatio). Keys strip the m. prefix and the .<hash> asset suffix -- the
 * payload's category icon slugs are the lookup keys. Frames without numeric
 * geometry are skipped. Measured 2026-11-17: zelda-totk's manifest yields
 * 104 -> 99 slugs over a 627x648 1x sheet (atlas 1254x1296 @2x).
 */
export function embeddedFramesToContract(frames) {
  const out = {};
  for (const [key, f] of Object.entries(frames ?? {})) {
    if (!f || typeof f !== 'object') continue;
    const { x, y, w, h, ratio } = f;
    if (![x, y, w, h].every((v) => Number.isFinite(v))) continue;
    const slug = key.replace(/^m\./, '').replace(/\.[0-9a-f]{8}$/i, '');
    if (!slug) continue;
    const d = ratio === 2 ? 2 : 1;
    out[slug] = { width: Math.round(w / d), height: Math.round(h / d), x: Math.round(x / d), y: Math.round(y / d) };
  }
  return out;
}
