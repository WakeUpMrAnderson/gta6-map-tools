// Pure parsers for the site's per-category guide pages: each guide is a table
// whose rows bind to exact map pins (`?locationIds=<pin id>` in the row's
// location link, plus data-region-id). The info cells arrive as HTML
// fragments (<p><strong>Label:</strong></p><ul><li>...) and are restructured
// HERE -- at scrape time -- into [{label, values}], so the viewer renders the
// facts in its own design language and never upstream markup.
//
// Regex-based by necessity (no DOM in node core, zero-dependency policy), but
// anchored to the measured page shape: the table is #items-table, rows carry
// data-region-id, and cells never nest another table. Failures throw with the
// page context so fetch-guides logs them durably rather than emitting a
// silently-empty guide.

/** Decode the handful of entities these pages actually use. */
const decode = (s) => s
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&#0?39;|&apos;/g, "'")
  .replace(/&quot;/g, '"')
  .replace(/&nbsp;/g, ' ');

const stripTags = (s) => decode(s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());

/**
 * The game's guide slugs, from the game page. The rendered hrefs vary between
 * page variants (full URLs, relative, plain `guides/<slug>` strings), so match
 * the path fact `guides/<slug>` scoped by the game prefix when present.
 */
export function parseGuideLinks(html, game) {
  const re = new RegExp(`(?:/${game}/)?guides/([a-z0-9-]+)`, 'g');
  const out = new Set();
  for (const m of html.matchAll(re)) {
    if (m[1] && m[1] !== 'guides') out.add(m[1]);
  }
  return [...out];
}

/**
 * One row's info cell -> [{label, values}]. The measured shapes:
 *   <p><strong>Security:</strong> Medium</p>              -> label + inline value
 *   <p><strong>Features:</strong></p><ul><li>ATM</li></ul> -> label + list values
 * Unlabelled text before the first label groups under a null label; stray
 * whitespace collapses. `html` is the CELL's inner HTML.
 */
export function parseInfoCell(html) {
  const info = [];
  let current = null;
  // Walk the cell's <p> and <ul> segments in document order.
  for (const m of html.matchAll(/<(p|ul)[^>]*>([\s\S]*?)<\/\1>/g)) {
    const seg = m[2];
    if (m[1] === 'p') {
      // After tag-stripping a labelled paragraph reads "Label: value" (the
      // colon is plain text in the source), so match on the colon.
      const strong = /^([^:<]{1,40}):\s*([\s\S]*)$/.exec(stripTags(seg));
      if (strong && seg.includes('<strong>')) {
        current = { label: decode(strong[1]).trim(), values: [] };
        const inline = stripTags(strong[2]);
        if (inline) current.values.push(inline);
        info.push(current);
      } else {
        const text = stripTags(seg);
        if (text) {
          if (!current) {
            current = { label: null, values: [] };
            info.push(current);
          }
          current.values.push(text);
        }
      }
    } else {
      for (const li of seg.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)) {
        const text = stripTags(li[1]);
        if (!text) continue;
        if (!current) {
          current = { label: null, values: [] };
          info.push(current);
        }
        current.values.push(text);
      }
    }
  }
  return info;
}

/* (stripTagsKeep retired: the colon is plain text once tags are stripped.) */

/**
 * One guide page -> { slug, url, title, intro, rows }.
 * Rows bind to pins: the location cell's `?locationIds=<id>` is the pin id.
 */
export function parseGuidePage(html, { game, slug }) {
  const url = `https://mapgenie.io/${game}/guides/${slug}`;
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1];
  const title = h1 ? stripTags(h1) : stripTags(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? slug);

  // Intro: the first non-empty <p> that is not itself a label paragraph,
  // taken from before the table.
  const beforeTable = html.slice(0, html.indexOf('<table'));
  let intro = '';
  for (const m of beforeTable.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
    const text = stripTags(m[1]);
    if (text && !/<strong>/.test(m[1])) { intro = text; break; }
  }

  const rows = [];
  for (const m of html.matchAll(/<tr[^>]*data-region-id="\d+"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const rowHtml = m[0];
    const cells = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]);
    // Expected: [found checkbox, item title, info, location link]. Some rows
    // (unfilled site data) render fewer cells -- keep what is there.
    const title = stripTags(cells[1] ?? '');
    if (!title) continue; // separator / empty rows

    const infoHtml = cells[2] ?? ''; // the measured shape: [found, item, info, location]
    const info = parseInfoCell(infoHtml);
    const locationId = Number(/locationIds=(\d+)/.exec(rowHtml)?.[1]) || null;
    const regionName = stripTags(/location-link-wrapper[\s\S]*?<a[^>]*>([^<]*)<\/a>/.exec(rowHtml)?.[1] ?? '');
    rows.push({
      title,
      regionId: Number(/data-region-id="(\d+)"/.exec(rowHtml)?.[1]) || null,
      region: regionName,
      locationId,
      info,
    });
  }

  return { slug, url, title, intro, rows };
}
