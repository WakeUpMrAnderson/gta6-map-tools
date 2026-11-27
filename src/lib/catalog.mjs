// The catalog's site-truth sort data (2026-11-22): the mapgenie.io homepage
// embeds exactly what the site's own games-list sort uses, and the sort
// dropdown there offers featured / latest / a-z / series -- the same four the
// hub ships. Measured, not assumed:
//
//   - featured  = each card's `featured-order` span, ascending. It is a dense
//     unique rank (0..N-1 over 277 cards) and the homepage's server-rendered
//     card order equals featured-order ascending on all 277 (doc order ==
//     fo-asc, 277/277). The maps API's game.order is a DIFFERENT field -- it
//     disagrees with the site's featured order on 277/277 games -- so the
//     homepage is the only honest source for this rank.
//   - latest    = the card's `release-date` span, epoch seconds; it matches
//     the maps API's game.mapgenie_release_date to the epoch on every game
//     checked (0 mismatches). The hub's Latest sort combines that with the
//     catalog's own discovery stamp (nextDiscoveredAt below) so games the
//     online update learned about newest literally sit first.
//   - series    = a `seriesGroups = [...]` literal in the page script: the
//     site's own named groups with their member game ids in display order
//     (47 groups covering 161 games; 116 games ungrouped).
//
// Everything here is pure and tolerant: a homepage whose markup changed
// parses to empty structures and the catalog degrades to name order -- it
// must never fail a rebuild over decoration. Zero dependencies.
//
// The featured-order/series data lives only in the homepage HTML; the
// maps-API game objects carry a DIFFERENT `order` field (measured 277/277
// disagreements), so the API alone cannot produce the site's Featured sort.

/**
 * Parse the homepage's embedded sort data.
 *
 * @param {string} html the mapgenie.io homepage HTML
 * @returns {{ featuredByGameId: Map<number, number>, seriesGroups: Array<{id:number,title:string|null,game_ids:number[]}> }}
 *   featuredByGameId: api game id -> the site's featured-order rank (dense,
 *   ascending = the site's Featured order; a game the homepage ranks gets a
 *   number, an unranked/announced one gets nothing).
 *   seriesGroups: the site's series in the site's own order, each with its
 *   member game ids in the group's display order.
 */
export function parseHomeSort(html) {
  const featuredByGameId = new Map();
  let seriesGroups = [];
  if (typeof html === 'string' && html) {
    // One card: data-game-id, then its title and the two hidden sort spans.
    // [\s\S]*? windows are lazy and short (a card is a few hundred bytes);
    // a markup change that breaks the match just yields fewer entries.
    const re = /data-game-id="(\d+)"[\s\S]*?class="card-title">[^<]*<[\s\S]*?class="release-date"[^>]*>\d+<[\s\S]*?class="featured-order"[^>]*>(\d+)</g;
    for (const m of html.matchAll(re)) {
      featuredByGameId.set(Number(m[1]), Number(m[2]));
    }
    const sg = /seriesGroups\s*=\s*(\[[\s\S]*?\]);\s*\n/.exec(html);
    if (sg) {
      try {
        seriesGroups = JSON.parse(sg[1])
          .filter((g) => g && Number.isFinite(g.id) && Array.isArray(g.game_ids))
          .map((g) => ({ id: g.id, title: typeof g.title === 'string' ? g.title : null, game_ids: g.game_ids.map(Number) }));
      } catch {
        seriesGroups = [];
      }
    }
  }
  return { featuredByGameId, seriesGroups };
}

/**
 * seriesGroups -> per-game-id {id, title, rank, pos}: `rank` is the group's
 * position in the site's own array (the Series sort's group order), `pos`
 * the game's position within the group. First mention wins -- the site's
 * arrays list a game once, and a duplicate would be upstream's ambiguity,
 * not ours to resolve twice.
 */
export function seriesByGameId(groups) {
  const out = new Map();
  (groups ?? []).forEach((g, rank) => {
    (g.game_ids ?? []).forEach((id, pos) => {
      if (!out.has(id)) out.set(id, { id: g.id, title: g.title, rank, pos });
    });
  });
  return out;
}

/**
 * discoveredAt for every game id: games the previous catalog already knew
 * keep their original stamp; games it has never seen get `nowISO` (one stamp
 * per build, so all games learned by the same update tie together and fall
 * through to the release-date tie-break). This is the field that makes the
 * hub's Latest sort put freshly-discovered games first after an online
 * update -- a rebuild must never re-stamp old games, or everything would
 * always read new.
 *
 * @param {Array<{id: string, discoveredAt?: string}>|null} prevGames
 * @param {Iterable<string>} gameIds
 * @param {string} nowISO
 * @returns {Map<string, string>}
 */
export function nextDiscoveredAt(prevGames, gameIds, nowISO) {
  const prev = new Map((prevGames ?? []).map((g) => [g.id, g.discoveredAt]));
  const out = new Map();
  for (const id of gameIds) out.set(id, prev.get(id) ?? nowISO);
  return out;
}

/**
 * The catalog's stored game order: featured-order ascending (the site's
 * Featured sort), unranked games last, name as the tie-break. The hub's
 * default view renders the stored order as-is, so this comparator IS the
 * default sort for every consumer of catalog.json.
 *
 * @param {{name: string, featuredOrder: number|null}} a
 * @param {{name: string, featuredOrder: number|null}} b
 */
export function featuredCompare(a, b) {
  const fa = a.featuredOrder ?? null;
  const fb = b.featuredOrder ?? null;
  if (fa !== null && fb !== null && fa !== fb) return fa - fb;
  if (fa !== null && fb === null) return -1;
  if (fa === null && fb !== null) return 1;
  const na = (a.name ?? '').toLowerCase();
  const nb = (b.name ?? '').toLowerCase();
  return na < nb ? -1 : na > nb ? 1 : 0;
}
