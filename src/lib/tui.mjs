// Pure rendering for the hub TUI (src/scripts/hub-tui.mjs), split out so the
// frame builder is unit-testable without a terminal -- the same split that
// keeps lib/ free of CLIs. Zero dependencies: strings, box-drawing characters
// and a handful of SGR codes only.
//
// The frame is built as ONE string and compared against the previous frame by
// the caller, which writes only on change -- a full repaint per tick would
// flicker on Windows terminals, and diffing strings is cheaper than an ANSI
// cell grid for a screen this small.
//
// Width discipline: every line is composed from segments whose VISIBLE width
// (SGR codes excluded, via visibleWidth) is computed exactly, and padding is
// appended only after the final RESET. Measuring a colourized string with
// .length truncates the visible content and wrecks the box -- the bug that
// motivated this module's test.

export const RESET = '\x1b[0m';
export const DIM = '\x1b[2m';
export const GREEN = '\x1b[32m';
export const YELLOW = '\x1b[33m';
export const RED = '\x1b[31m';
export const REVERSE = '\x1b[7m';

/** Human bytes: 0 B / 745 KB / 12.3 MB / 2.1 GB. Null or non-finite -> em dash. */
export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** A progress bar of exactly `width` cells: ▓ filled, ░ empty. */
export function bar(pct, width) {
  const w = Math.max(0, width);
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((p / 100) * w);
  return '▓'.repeat(filled) + '░'.repeat(w - filled);
}

/** The last `n` lines of a possibly \r\n-separated blob (a log file tail). */
export function tailLines(text, n) {
  if (typeof text !== 'string' || n <= 0) return [];
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-n);
}

/** Milliseconds as `2h 14m` / `5m 03s` / `12s`. */
export function fmtUptime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

/**
 * Display order for the maps panel: active jobs first (they are why you opened
 * the TUI), then ready maps, then everything else, each group alphabetical by
 * key. Returns a new array; the input is not mutated.
 */
export function orderMaps(maps, jobs) {
  const rank = (m) => {
    if (jobs.some((j) => j.key === m.key)) return 0;
    if (m.status === 'ready') return 1;
    if (m.status === 'error') return 2;
    return 3;
  };
  return [...maps].sort((a, b) => rank(a) - rank(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Arrow-key traversal over the SAME sequence the maps panel renders
 * (orderMaps). The shell keeps `maps` in catalog order, so stepping that
 * array moved the highlight across the panel's rank groups -- the reported
 * bug where a keypress from mid-panel "not downloaded" landed on a ready
 * row (measured 2026-11-09). A key the panel does not render (a game-level
 * job key, null) resolves to the first row so the arrows always answer;
 * the ends clamp. Returns the new key, or null when there is nothing to
 * select.
 */
export function moveSelection(maps, jobs, selectedKey, delta) {
  const ordered = orderMaps(maps, jobs);
  if (!ordered.length) return null;
  const idx = ordered.findIndex((m) => m.key === selectedKey);
  const next = idx < 0 ? 0 : Math.max(0, Math.min(ordered.length - 1, idx + delta));
  return ordered[next].key;
}

/** Strip SGR sequences so a string's visible width can be measured. */
export function visibleWidth(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '').length;
}

function truncate(s, w) {
  if (w <= 0) return '';
  return s.length <= w ? s : s.slice(0, Math.max(0, w - 1)) + '…';
}

/** Plain-text fit: truncate to w visible cells, then space-pad to exactly w. */
function fit(s, w) {
  const t = truncate(s, w);
  return t.length < w ? t + ' '.repeat(w - t.length) : t;
}

/** Pad an already-colourized line to exactly `w` visible cells. Never truncates. */
function padLine(line, w) {
  return line + ' '.repeat(Math.max(0, w - visibleWidth(line)));
}

/** Colourize one text segment (or leave it plain when colour is null). */
function seg(text, colour) {
  return colour ? colour + text + RESET : text;
}

/**
 * A colourized row assembled from {t: text, c: colour|null} segments, padded
 * to exactly `w` visible cells. Padding lands after the final RESET, so the
 * visible width is the sum of the segments' widths.
 */
function composeRow(segments, w) {
  const visible = segments.reduce((a, s) => a + visibleWidth(s.t), 0);
  const body = segments.map((s) => seg(s.t, s.c)).join('');
  return padLine(body, Math.max(w, visible)) && body + ' '.repeat(Math.max(0, w - visible));
}

// Layout budget: header border (1) + info row (1) + maps separator (1) + log
// separator (1) + bottom border (1) + help row (1) = 6 fixed rows; everything
// else is shared between the maps and log panels, with floors so both stay
// legible on small terminals.
const FIXED = 6;
const LOG_MAX = 8;
const MAPS_MIN = 4;
const LOG_MIN = 2;

function panelBorder(left, right, label, width) {
  const labelPart = `─ ${label} `;
  const rest = Math.max(0, width - labelPart.length - 2);
  return `${left}${labelPart}${'─'.repeat(rest)}${right}`;
}

/** One maps-panel row: exact visible width `w`. Colour is applied per segment. */
function mapRow(map, job, w, selected) {
  let glyph, colour, body;
  if (job) {
    glyph = '▸';
    colour = YELLOW;
    const barW = Math.max(6, Math.min(18, w - 40));
    const pct = String(Math.round(job.progress ?? 0)).padStart(3);
    body = `${job.stage || job.status || 'working'} ${pct}% ${bar(job.progress ?? 0, barW)}`;
  } else if (map.status === 'ready') {
    glyph = '●';
    colour = GREEN;
    body = `ready ${map.sizeText ?? '—'}`;
  } else if (map.status === 'error') {
    glyph = '✗';
    colour = RED;
    body = 'error (see hub)';
  } else {
    glyph = '○';
    colour = DIM;
    body = 'not downloaded';
  }
  // Key column gets the slack; the body column only needs its own width.
  const keyW = Math.max(8, w - 2 - visibleWidth(body));
  const bodyW = w - 2 - keyW;
  const coloured = seg(`${glyph} `, colour) + fit(map.key, keyW) + seg(fit(body, bodyW), colour);
  return selected ? REVERSE + coloured + ' '.repeat(Math.max(0, w - visibleWidth(coloured))) + RESET : coloured;
}

/**
 * Build the whole frame. `state`:
 *   server: { running, pid, port, uptimeMs, responding }
 *   jobs:   [{ key, status, stage, progress }]          (live /api/status rows)
 *   maps:   [{ key, title, status, sizeText }]          (flattened catalog)
 *   logLines: [string]                                  (server log tail or active job log)
 *   selectedKey: string|null
 *   notice: string|null                                 (transient ctl feedback)
 */
export function renderFrame(state, cols, rows) {
  const width = Math.max(40, cols ?? 80);
  const height = Math.max(12, rows ?? 24);
  const inner = width - 2;

  const s = state.server ?? {};
  const jobs = state.jobs ?? [];
  const maps = state.maps ?? [];
  const ordered = orderMaps(maps, jobs);
  const jobByKey = new Map(jobs.map((j) => [j.key, j]));

  // Log region height: give the maps room first, cap the log at LOG_MAX.
  const logH = Math.max(LOG_MIN, Math.min(LOG_MAX, height - FIXED - MAPS_MIN));
  const mapsH = Math.max(MAPS_MIN, height - FIXED - logH);

  const readyCount = maps.filter((m) => m.status === 'ready').length;
  const lines = [];

  // Header border + info row (segments coloured individually, padded as one).
  lines.push(panelBorder('┌', '┐', 'hub', width));
  const headSegments = [{ t: ' mapgenie hub · ', c: DIM }];
  if (s.running) {
    headSegments.push(
      { t: `pid ${s.pid ?? '?'}` },
      { t: ' · ', c: DIM },
      { t: `up ${fmtUptime(s.uptimeMs)}` },
      { t: ' · ', c: DIM },
      { t: `port ${s.port}` },
      { t: ' · ', c: DIM },
      s.responding === false
        ? { t: 'not responding', c: YELLOW }
        : { t: `${readyCount}/${maps.length} ready` },
    );
  } else {
    headSegments.push({ t: 'STOPPED', c: RED }, { t: ' · ', c: DIM }, { t: 'press s to start', c: DIM });
  }
  lines.push(`│${padToInner(headSegments, inner)}│`);

  lines.push(panelBorder('├', '┤', 'maps', width));

  // Maps region with a scrolling window that keeps the selection visible.
  const selIdx = Math.max(0, ordered.findIndex((m) => m.key === state.selectedKey));
  const start = Math.max(0, Math.min(selIdx - Math.floor(mapsH / 2), ordered.length - mapsH));
  const shown = ordered.slice(start, start + mapsH);
  for (let i = 0; i < mapsH; i++) {
    const m = shown[i];
    if (!m) { lines.push(`│${' '.repeat(inner)}│`); continue; }
    // While a job runs, its live status text outranks the catalog's last
    // persisted state (the catalog says "not-added" the moment a download
    // starts, and only flips to ready at the end).
    lines.push(`│${padLine(mapRow(m, jobByKey.get(m.key), inner, m.key === state.selectedKey), inner)}│`);
  }

  // Fold the scroll position into the log separator so it costs no row. The
  // range describes the MAPS window above (user report 2026-11-16: "log ·
  // 10–25/794" read as log content); the label names what it counts.
  const rangeLabel = ordered.length > mapsH ? `maps ${start + 1}–${start + shown.length}/${ordered.length} · log` : 'log';
  lines.push(panelBorder('├', '┤', rangeLabel, width));

  const logLines = (state.logLines ?? []).slice(-logH);
  for (let i = 0; i < logH; i++) {
    const l = logLines[i];
    lines.push(`│${l ? padLine(DIM + truncate(l, inner) + RESET, inner) : ' '.repeat(inner)}│`);
  }

  lines.push(`└${'─'.repeat(inner)}┘`);
  const help = ' s start · x stop · r restart · b browse · ↑↓ select · q quit'
    + (state.notice ? ` · ${state.notice}` : '');
  lines.push(DIM + fit(help, width) + RESET);

  return lines.join('\n');
}

/** Header info row: segments joined, padded to exactly `inner` visible cells. */
function padToInner(segments, inner) {
  const body = segments.map((x) => seg(x.t, x.c)).join('');
  return body + ' '.repeat(Math.max(0, inner - visibleWidth(body)));
}
