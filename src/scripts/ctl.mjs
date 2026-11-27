#!/usr/bin/env node
// Process control for the offline hub.
//
//   node scripts/ctl.mjs start | stop | restart | status | rebuild | logs
//
// run.bat / run.sh / run.ps1 are thin wrappers around this file, so every
// platform has one entry point and this is the only place that knows the
// details.
import { spawn } from 'node:child_process';
import { readFile, writeFile, rm, mkdir, open, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings } from '../lib/settings.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// The state dir follows the relocated archive root (BACKLOG 11): the pidfile
// and log live wherever settings.json's dataDir points, so restart works
// from either location. ctl itself reads settings.json directly -- it is the
// process that hands the server its OUT_DIR env.
const SETTINGS = readSettings(ROOT);
const STATE = SETTINGS.dataDir ? path.join(SETTINGS.dataDir, '.state') : path.join(ROOT, 'out', '.state');
const PID_FILE = path.join(STATE, 'server.pid');
const SERVER_LOG = path.join(STATE, 'server.log');
const PORT = process.env.PORT ?? '8899';
const URL = `http://localhost:${PORT}/`;

const cmd = (process.argv[2] ?? 'start').toLowerCase();

async function readPid() {
  try {
    return Number((await readFile(PID_FILE, 'utf8')).trim()) || null;
  } catch {
    return null;
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Pure parse of `tasklist /FI "PID eq <pid>" /FO CSV /NH` output: true only
// when a CSV row names the node image, i.e. the pid we are about to kill was
// spawned as a node process. The INFO no-match line (any locale), any other
// image, and garbage all return false -- stop() then refuses, it never
// guesses. Pure so test/ctl.test.mjs can pin it on hermetic strings.
export function tasklistImageIsNode(output) {
  if (!output) return false;
  for (const line of String(output).split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/);
    if (m && /^node(\.exe)?$/i.test(m[1])) return true;
  }
  return false;
}

// The pidfile can name a pid recycled by an unrelated process after a crash;
// alive() only proves SOMETHING owns it. Verify the image/command is node
// before killing: win32 asks tasklist, posix reads /proc/<pid>/comm. Any
// outcome the check cannot determine -- spawn failure, unreadable output, a
// non-node image -- returns false, and stop() refuses rather than kill an
// innocent process (fail-safe).
async function looksLikeOurServer(pid) {
  if (process.platform === 'win32') {
    const out = await new Promise((resolve) => {
      const child = spawn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let buf = '';
      child.stdout.on('data', (d) => { buf += d; });
      child.on('error', () => resolve(null));
      child.on('close', () => resolve(buf));
    });
    return tasklistImageIsNode(out);
  }
  try {
    return (await readFile(`/proc/${pid}/comm`, 'utf8')).trim() === 'node';
  } catch {
    return false;
  }
}

// The hand-written viewer pages (out/viewer/, tracked source) are copied into
// the archive's viewer dir on every start: serve.mjs prefers the repo copies
// over HTTP, but a file:// open of the archive's index.html reads these bytes
// directly, so a UI edit must reach the archive before the boot, not after.
async function deployViewerPages() {
  const viewerDir = SETTINGS.dataDir ? path.join(SETTINGS.dataDir, 'viewer') : path.join(ROOT, 'out', 'viewer');
  for (const name of ['hub.html', 'index.html', 'settings.html']) {
    const src = path.join(ROOT, 'out', 'viewer', name);
    const dst = path.join(viewerDir, name);
    try {
      const [a, b] = await Promise.all([readFile(src), readFile(dst)]);
      if (!a.equals(b)) await copyFile(src, dst);
    } catch { /* no tracked copy yet, or the archive viewer dir is absent */ }
  }
}

async function start() {
  const pid = await readPid();
  if (alive(pid)) {
    console.log(`already running (pid ${pid}) at ${URL}`);
    return 0;
  }
  await mkdir(STATE, { recursive: true });
  await deployViewerPages();
  const out = await open(SERVER_LOG, 'a');
  const child = spawn(process.execPath, ['src/server/serve.mjs'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', out.fd, out.fd],
    env: { ...process.env, PORT: String(PORT), ...(SETTINGS.dataDir ? { OUT_DIR: SETTINGS.dataDir } : {}) },
    // Windows opens a console window for a detached child unless told not to.
    windowsHide: true,
  });
  child.unref();
  await writeFile(PID_FILE, String(child.pid));
  console.log(`started (pid ${child.pid}) on ${URL}`);
  console.log(`server log: ${path.relative(ROOT, SERVER_LOG)}`);
  return 0;
}

async function stop() {
  const pid = await readPid();
  if (!alive(pid)) {
    await rm(PID_FILE, { force: true });
    console.log('not running');
    return 0;
  }
  if (!(await looksLikeOurServer(pid))) {
    console.error(`refusing to kill pid ${pid}: it does not verify as this hub's node server (possibly a recycled pid)`);
    console.error(`if you are sure it is ours, kill it by hand (taskkill /PID ${pid} /F on win32, kill ${pid} on posix) and delete ${PID_FILE}`);
    return 1;
  }
  process.kill(pid, 'SIGTERM');
  await rm(PID_FILE, { force: true });
  console.log(`stopped (pid ${pid})`);
  return 0;
}

async function status() {
  const pid = await readPid();
  if (alive(pid)) {
    console.log(`running (pid ${pid}) at ${URL}`);
    return 0;
  }
  console.log('not running');
  return 1;
}

/** Rebuild every ready map's overlay, then the catalog. In place, no network. */
async function rebuild() {
  const steps = [];
  try {
    const catalog = JSON.parse(await readFile(path.join(ROOT, 'out/viewer/catalog.json'), 'utf8'));
    for (const game of catalog.games) {
      for (const map of game.maps) {
        if (map.status === 'ready') steps.push(['src/pipeline/build-viewer-data.mjs', [`${game.id}/${map.slug}`]]);
      }
    }
  } catch {
    console.log('no catalog yet — only the catalog will be built');
  }
  // Catalog last, so it records the overlays and sizes the steps above just wrote.
  steps.push(['src/pipeline/build-catalog.mjs', []]);
  for (const [script, args] of steps) {
    console.log(`\n$ node ${script} ${args.join(' ')}`.trim());
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, stdio: 'inherit' });
      child.on('close', resolve);
    });
    if (code !== 0) {
      console.error(`\n${script} exited ${code}`);
      return code;
    }
  }
  console.log('\nrebuild complete');
  return 0;
}

async function logs() {
  try {
    process.stdout.write(await readFile(SERVER_LOG, 'utf8'));
  } catch {
    console.log('no server log yet');
  }
  return 0;
}

// stop() can refuse (non-node pid behind the pidfile); a refused restart must
// not fall through into start(), which would read the same stale pidfile and
// report "already running" with exit 0.
const actions = { start, stop, restart: async () => (await stop()) || start(), status, rebuild, logs };

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!actions[cmd]) {
    console.error(`unknown command "${cmd}"`);
    console.error('usage: run <start|stop|restart|status|rebuild|logs>');
    process.exit(2);
  }
  process.exit(await actions[cmd]());
}