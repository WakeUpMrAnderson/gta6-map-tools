// Pure helpers for the guides surface: take-value parsing (sort + earnings),
// the refresh diff between two guides captures, and pin clustering math for
// the map's low-zoom bubbles. No DOM, no network -- everything here is
// unit-tested against the measured GTA 6 shapes.

/**
 * Parse a take-value string ("$5,000 - $15,000", "$205,000") to its TOP end
 * in dollars -- the sort key and the earnings sum both use the top end (the
 * best-case haul). Unparseable -> null, so rows without a range sort last
 * and never poison the sum.
 */
export function takeValueMax(text) {
  if (typeof text !== 'string') return null;
  const numbers = [...text.matchAll(/\$?([\d,]+(?:\.\d+)?)/g)]
    .map((m) => Number(m[1].replace(/,/g, '')))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (numbers.length === 0) return null;
  return Math.max(...numbers);
}

/** A row's top take value from its structured info ([{label, values}]). */
export function rowTakeValue(info) {
  for (const e of info ?? []) {
    if (!/take value|haul|payout/i.test(e.label ?? '')) continue;
    for (const v of e.values) {
      const n = takeValueMax(v);
      if (n != null) return n;
    }
  }
  return null;
}

/**
 * The refresh diff: rows keyed by locationId (stable site pin ids), compared
 * per guide slug. Returns { added, removed, changed } as flat lists of
 * { slug, title, locationId } -- "changed" = same locationId, different
 * title (the only mutable row content the site serves).
 */
export function diffGuides(oldGuides, newGuides) {
  const key = (r) => (r.locationId != null ? `id:${r.locationId}` : `t:${r.title}`);
  const added = [];
  const removed = [];
  const changed = [];
  const oldBySlug = new Map((oldGuides ?? []).map((g) => [g.slug, g]));
  const newBySlug = new Map((newGuides ?? []).map((g) => [g.slug, g]));
  for (const [slug, g] of newBySlug) {
    const prev = oldBySlug.get(slug);
    if (!prev) {
      for (const r of g.rows) added.push({ slug, title: r.title, locationId: r.locationId, kind: 'guide' });
      continue;
    }
    const prevByKey = new Map(prev.rows.map((r) => [key(r), r]));
    for (const r of g.rows) {
      const k = key(r);
      if (!prevByKey.has(k)) added.push({ slug, title: r.title, locationId: r.locationId });
      else if (r.title !== prevByKey.get(k).title) changed.push({ slug, title: r.title, locationId: r.locationId });
    }
  }
  for (const [slug, g] of oldBySlug) {
    const next = newBySlug.get(slug);
    if (!next) {
      for (const r of g.rows) removed.push({ slug, title: r.title, locationId: r.locationId, kind: 'guide' });
      continue;
    }
    const nextKeys = new Set(next.rows.map(key));
    for (const r of g.rows) {
      if (!nextKeys.has(key(r))) removed.push({ slug, title: r.title, locationId: r.locationId });
    }
  }
  return { added, removed, changed };
}

/**
 * Cluster pins for a low-zoom bubble pass: screen-space grid, one bubble per
 * occupied cell. `points` carry x/y (z14 tile units), projected by `proj` to
 * [px, py]; `cell` is the screen cell size. Returns bubbles
 * { px, py, count, found } -- found accumulates the tracker's dimmed pins so
 * progress reads even at clustering zoom. Pure: the caller decides drawing.
 */
export function clusterPins(points, proj, { cell = 36, isFound = () => false } = {}) {
  const grid = new Map();
  for (const p of points) {
    const [px, py] = proj(p);
    const kx = Math.floor(px / cell);
    const ky = Math.floor(py / cell);
    const k = `${kx},${ky}`;
    let b = grid.get(k);
    if (!b) {
      b = { sx: 0, sy: 0, count: 0, found: 0 };
      grid.set(k, b);
    }
    b.sx += px;
    b.sy += py;
    b.count += 1;
    if (isFound(p)) b.found += 1;
  }
  return [...grid.values()].map((b) => ({ px: b.sx / b.count, py: b.sy / b.count, count: b.count, found: b.found }));
}
