#!/usr/bin/env node
// Interactive terminal dashboard for the offline hub (single instance).
//
//   node src/scripts/hub-tui.mjs          # full-screen TUI
//   node src/scripts/hub-tui.mjs --once   # render one frame and exit (smoke test)
//
// Zero dependencies by policy (AGENTS.md): readline keypresses, raw ANSI via
// src/lib/tui.mjs's pure frame builder, and the hub's own HTTP surfaces.
// The TUI reimplements nothing: live status comes from GET /api/status (the
// same feed hub.html polls), the map list from GET /api/catalog, job logs
// from the status rows' logs[] (logBoth keeps them out of server.log), and
// process control shells out to src/scripts/ctl.mjs, which owns the pidfile.
//
// Proxy note: this process may inherit NODE_USE_ENV_PROXY/HTTP_PROXY from the
// shell it was launched from (downloads need them through serve's children).
// Localhost is always appended to NO_PROXY so the API polls never detour
// through the proxy (the machine rule in knowledge/configuration.md).
import { spawn } from 'node:child_process';
import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readSettings } from '../lib/settings.mjs';
import { fmtBytes, moveSelection, renderFrame, tailLines } from '../lib/tui.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// The state dir follows the relocated archive root (BACKLOG 11) with the same
// rule ctl.mjs implements: the pidfile and log live wherever settings.json's
// dataDir points. Hardcoding ROOT/out/.state left the dashboard reading a
// directory that no longer exists -- pid "?" and "(no server log yet)" while
// the hub ran fine (measured 2026-11-09).
const SETTINGS = readSettings(ROOT);
const STATE = SETTINGS.dataDir
  ? path.join(SETTINGS.dataDir, '.state')
  : path.join(ROOT, 'out', '.state');
const PID_FILE = path.join(STATE, 'server.pid');
const SERVER_LOG = path.join(STATE, 'server.log');
const PORT = process.env.PORT ?? '8899';
const BASE = `http://localhost:${PORT}`;
const ONCE = process.argv.includes('--once');
const ONCE_ROWS = 20;

process.env.NO_PROXY = [process.env.NO_PROXY, 'localhost,127.0.0.1'].filter(Boolean).join(',');

const state = {
  server: { running: false, pid: null, port: PORT, uptimeMs: null, responding: false },
  jobs: [],
  maps: [],
  logLines: [],
  selectedKey: null,
  notice: '',
};

let lastFrame = null;
let actionBusy = false;
let noticeTimer = null;

const fetchText = async (p, timeoutMs = 800) => {
  const r = await fetch(`${BASE}${p}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
};

async function pidInfo() {
  try {
    const pid = Number((await readFile(PID_FILE, 'utf8')).trim()) || null;
    if (!pid) return { pid: null, uptimeMs: null };
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* gone */ }
    let uptimeMs = null;
    if (alive) {
      try { uptimeMs = Date.now() - (await stat(PID_FILE)).mtimeMs; } catch { /* raced */ }
    }
    return { pid: alive ? pid : null, uptimeMs };
  } catch {
    return { pid: null, uptimeMs: null };
  }
}

async function pollStatus() {
  const { pid, uptimeMs } = await pidInfo();
  try {
    state.jobs = JSON.parse(await fetchText('/api/status'));
    state.server = { running: true, pid, port: PORT, uptimeMs, responding: true };
  } catch {
    state.jobs = [];
    // A pid that is alive but not answering is more useful than a flat
    // "stopped": it names the state the user can actually fix.
    state.server = { running: pid !== null, pid, port: PORT, uptimeMs, responding: false };
  }
  // Keep the selection anchored to a key that still exists.
  if (!state.maps.some((m) => m.key === state.selectedKey)) {
    state.selectedKey = firstInterestingKey() ?? state.maps[0]?.key ?? null;
  }
}

async function refreshCatalog() {
  try {
    const c = JSON.parse(await fetchText('/api/catalog', 4000));
    state.maps = c.games.flatMap((g) =>
      g.maps.map((m) => ({
        key: `${g.id}/${m.slug}`,
        title: m.title,
        status: m.status,
        sizeText: fmtBytes(m.sizeBytes),
      })),
    );
  } catch {
    /* catalog unavailable: the maps panel keeps its last content */
  }
}

function firstInterestingKey() {
  // Active job first, then the first ready map: the two things you open the
  // TUI to look at.
  const job = state.jobs[0];
  if (job) return job.key;
  return state.maps.find((m) => m.status === 'ready')?.key ?? null;
}

/** Server log tail: the last 64 KB is plenty for a dashboard. */
async function tailServerLog() {
  try {
    const h = await stat(SERVER_LOG);
    const fh = await open(SERVER_LOG, 'r');
    const start = Math.max(0, h.size - 64 * 1024);
    const buf = Buffer.alloc(Math.min(h.size, 64 * 1024));
    await fh.read(buf, 0, buf.length, start);
    await fh.close();
    state.logLines = tailLines(buf.toString('utf8'), 400);
  } catch {
    state.logLines = ['(no server log yet)'];
  }
}

/**
 * Log panel content: the active job's own tail while one runs (logBoth keeps
 * job output in memory + SSE, so server.log is quiet during downloads), the
 * server lifecycle log otherwise.
 */
async function refreshLog() {
  const job = state.jobs[0];
  if (job && Array.isArray(job.logs) && job.logs.length) {
    state.logLines = job.logs.slice(-400).map((l) => `[${job.key.split('/')[1]}] ${l}`);
    return;
  }
  await tailServerLog();
}

async function ctl(action) {
  if (actionBusy) return;
  actionBusy = true;
  state.notice = `$ ctl ${action} …`;
  paint(true);
  try {
    const child = spawn(process.execPath, ['src/scripts/ctl.mjs', action], { cwd: ROOT });
    let out = '';
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { out += d; });
    const code = await new Promise((res) => child.on('close', res));
    state.notice = `ctl ${action} (exit ${code}): ${(out.trim().split('\n')[0] ?? '').trim()}`;
    await pollStatus();
  } catch (e) {
    state.notice = `ctl ${action} failed: ${e.message}`;
  } finally {
    actionBusy = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { state.notice = ''; paint(true); }, 6000);
    paint(true);
  }
}

function browse() {
  const url = `${BASE}/viewer/hub.html`;
  const [cmd, args] = process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, windowsHide: true }).unref();
  state.notice = `opened ${url}`;
  paint(true);
}

// ---- painting -----------------------------------------------------------

function paint(force = false) {
  if (ONCE) return;
  const frame = renderFrame(state, process.stdout.columns, process.stdout.rows);
  if (!force && frame === lastFrame) return;
  // Reposition instead of clearing when a frame was drawn before: a clear
  // flashes on Windows terminals, a same-size overwrite does not.
  process.stdout.write((lastFrame === null ? '\x1b[2J' : '') + '\x1b[H' + frame);
  lastFrame = frame;
}

function enterAltScreen() {
  process.stdout.write('\x1b[?1049h\x1b[?25l');
}
function leaveAltScreen() {
  process.stdout.write('\x1b[?1049l\x1b[?25h');
}

// ---- main ---------------------------------------------------------------

function quit() {
  leaveAltScreen();
  try { process.stdin.setRawMode(false); } catch { /* already gone */ }
  process.exit(0);
}

async function main() {
  await Promise.all([pollStatus(), refreshCatalog(), refreshLog()]);
  state.selectedKey ??= firstInterestingKey();

  if (ONCE) {
    process.stdout.write(renderFrame(state, Number(process.env.COLUMNS) || 100, ONCE_ROWS) + '\n');
    return;
  }

  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    console.error('hub-tui needs a terminal (or --once for a single frame)');
    process.exit(2);
  }

  enterAltScreen();
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  process.stdout.on('resize', () => paint(true));

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('keypress', (_str, key) => {
    if (key?.ctrl && key.name === 'c') return quit();
    // Traversal walks the same ranked order the panel renders (lib/tui.mjs
    // moveSelection): state.maps is catalog order, and stepping THAT moved
    // the highlight across the rank groups -- down from a mid-panel
    // not-downloaded row landed on a ready row (user report, 2026-11-09).
    switch (key?.name) {
      case 'q': return quit();
      case 'up': case 'k': {
        const next = moveSelection(state.maps, state.jobs, state.selectedKey, -1);
        if (next && next !== state.selectedKey) { state.selectedKey = next; paint(true); }
        return;
      }
      case 'down': case 'j': {
        const next = moveSelection(state.maps, state.jobs, state.selectedKey, 1);
        if (next && next !== state.selectedKey) { state.selectedKey = next; paint(true); }
        return;
      }
      case 's': return void ctl('start');
      case 'x': return void ctl('stop');
      case 'r': return void ctl('restart');
      case 'b': return browse();
      default: return;
    }
  });

  setInterval(() => { pollStatus().then(refreshLog).then(() => paint()); }, 1000);
  setInterval(() => refreshCatalog().then(() => paint()), 15000);
  // Advance uptime between pidfile polls so the header ticks every second.
  setInterval(() => {
    if (Number.isFinite(state.server.uptimeMs)) state.server.uptimeMs += 1000;
  }, 1000);
  paint(true);
}

process.on('uncaughtException', (e) => {
  leaveAltScreen();
  console.error('hub-tui crashed:', e);
  process.exit(1);
});

main();
