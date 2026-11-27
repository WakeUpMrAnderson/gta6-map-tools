// Minimal static file server + Hub API for the offline mirror.
//
// Serves out/ over http://localhost:8899 and exposes the catalog, per-map
// status, add/remove/re-verify/cancel operations and an SSE log stream for
// out/viewer/hub.html.
//
// Long operations run as child processes. Each job is cancellable: the child
// is SIGTERMed and its stage loop stops at the next await. Partial tiles are
// left on disk because mirror.mjs is resumable, so a later Download continues
// instead of re-fetching.
//
// Verify jobs (BACKLOG 2c) are the read-only half of map maintenance: they run
// `mirror.mjs --verify <key>` (no network) and parse the child's final
// VERIFY-SUMMARY line into a per-map record under out/.state/verify/, served
// whole by GET /api/verify. Re-download stays the fix; verify only reports.
import { createServer } from 'node:http';
import { readFile, readdir, mkdir, stat, rm, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { MAPS } from '../lib/maps.mjs';
import { countPointsOutside } from '../lib/extent.mjs';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { createStorageCache } from '../lib/storage.mjs';
import { readSettings, spawnEnv } from '../lib/settings.mjs';
import { outRoot } from '../lib/paths.mjs';
import { clearErrors, logError, logWarn, readErrors } from '../lib/errors.mjs';

const ROOT = outRoot();   // BACKLOG 11: relocatable via settings.json dataDir
const PORT = Number(process.env.PORT ?? 8899);
// The generated registry lives beside maps.mjs (src/lib/), which resolves it
// from its own module URL. This path was cwd-relative `lib/` and survived the
// src/ split unchanged -- pointing at a directory that no longer exists, so
// `registered()` never saw hub-added maps and the Add write itself failed with
// ENOENT. Derived from this module's URL so it tracks the file, not the cwd.
const GENERATED = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'maps.generated.json');
// The two hand-written viewer pages' tracked source (out/viewer/, the
// .gitignore exception). Module-derived like GENERATED so it tracks the file,
// not the cwd. When the repo carries them, HTTP serves those bytes directly
// (a UI edit lands on restart; the P0 harness exercises the tracked source,
// not a possibly-stale archive snapshot) -- ctl start additionally copies
// them into the archive so file:// opens read fresh bytes too.
const REPO_VIEWER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'out', 'viewer');
const TRACKED_PAGES = new Set(['hub.html', 'index.html', 'settings.html']);
const REPO = process.cwd();
const SETTINGS_FILE = path.join(REPO, 'settings.json');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};
// Text payloads compress well (Hyrule's overlay.js: 2.38 MB -> 610 KB, measured
// 2026-11-16) and revalidate per request; tiles and media are content-once for
// the hour a browsing session spans but can legitimately change after a
// re-download, so they get a bounded freshness window instead of immutable.
const TEXT_TYPES = new Set(['.html', '.json', '.js', '.css', '.svg']);

const mapStatuses = new Map();
const sseClients = new Map();
const runningChildren = new Map(); // key -> Set<ChildProcess>
const cancelled = new Set();
// /api/storage walks the whole archive (11-13.6 s measured on the real tree)
// and the hub page calls it on every load — TTL-cached, invalidated whenever
// a map operation finishes so fresh bytes show up immediately.
const storageCache = createStorageCache();
// Which map keys each game job (download-all / verify-all) owns -- the game
// cancel route kills exactly these, never an independently started op.
const gameJobKeys = new Map();

// Busy lock: ONE registry for every in-flight operation (BACKLOG 2c). Resource
// -> current op label; a second action on a busy resource answers
// 409 { error: 'busy', current } instead of two processes racing on the same
// files. Resources are map keys ('game/slug'), game jobs ('game:<id>'),
// 'catalog', 'covers' and 'settings'. Every route that starts work claims the
// lock first and releases it in the job's finally -- including remove, so a
// remove can never land under a running verify or download.
const busyLocks = new Map(); // resource -> op label

// Download slot semaphore (BACKLOG 11): downloadConcurrency bounds EVERY map
// download -- download-all workers AND independent single-map clicks (the
// user's report: at concurrency 1, two manual Download clicks still ran in
// parallel because the setting gated only the batch queue). Slots are read
// at acquire time, so a setting change applies to jobs that start later; a
// hand-off to a queued waiter can transiently exceed a just-shrunk limit
// until those jobs finish (verify's slots share the property).
let downloadSlotsBusy = 0;
const downloadSlotQueue = [];
function acquireDownloadSlot() {
  const limit = Math.max(1, Math.min(2, readSettings(REPO).downloadConcurrency));
  if (downloadSlotsBusy < limit) { downloadSlotsBusy++; return Promise.resolve(); }
  return new Promise((resolve) => downloadSlotQueue.push(resolve));
}
function releaseDownloadSlot() {
  const next = downloadSlotQueue.shift();
  if (next) next(); // hand the slot straight to the FIFO head
  else downloadSlotsBusy = Math.max(0, downloadSlotsBusy - 1);
}

/** Claim `resource` for `label`; false when something already holds it. */
function tryLock(resource, label) {
  if (busyLocks.has(resource)) return false;
  busyLocks.set(resource, label);
  return true;
}

function unlock(resource) { busyLocks.delete(resource); }

/** The lock held on `game`'s job key or any of its map keys, if any. */
function gameLock(game) {
  const jobKey = 'game:' + game;
  if (busyLocks.has(jobKey)) return { key: jobKey, label: busyLocks.get(jobKey) };
  const prefix = game + '/';
  for (const [k, label] of busyLocks) {
    if (k.startsWith(prefix)) return { key: k, label };
  }
  return null;
}

class CancelledError extends Error {
  constructor() { super('cancelled'); this.name = 'CancelledError'; }
}

function ensureStatus(key, game, slug) {
  if (!mapStatuses.has(key)) {
    mapStatuses.set(key, {
      key, game, slug,
      status: 'not-added', stage: '', progress: 0,
      logs: [], updatedAt: new Date().toISOString(),
    });
  }
  return mapStatuses.get(key);
}

function setMapStatus(key, patch) {
  const s = mapStatuses.get(key);
  if (!s) return;
  Object.assign(s, patch, { updatedAt: new Date().toISOString() });
}

function broadcast(key, payload) {
  const clients = sseClients.get(key);
  if (!clients) return;
  const frame = 'data: ' + JSON.stringify(payload) + '\n\n';
  for (const res of clients) {
    try { res.write(frame); } catch { clients.delete(res); }
  }
}

function addLog(key, line) {
  const s = mapStatuses.get(key);
  if (!s) return;
  const text = String(line).replace(/\s+$/, '');
  if (!text) return;
  s.logs.push(text);
  if (s.logs.length > 2000) s.logs.splice(0, s.logs.length - 2000);
  s.updatedAt = new Date().toISOString();
  broadcast(key, { line: text });
}

function logBoth(key, logKey, line) {
  addLog(key, line);
  if (logKey && logKey !== key) addLog(logKey, `[${key.split('/')[1]}] ${line}`);
}

async function registered(key) {
  if (MAPS[key]) return true;
  try {
    const gen = JSON.parse(await readFile(GENERATED, 'utf8'));
    return Boolean(gen[key]);
  } catch {
    return false;
  }
}

/** Kill every child process owned by a key and mark it cancelled. */
function cancelKey(key) {
  cancelled.add(key);
  const kids = runningChildren.get(key);
  if (kids) {
    for (const child of kids) {
      try { child.kill('SIGTERM'); } catch {}
    }
  }
}

/**
 * Run one pipeline step. `progress` (when given) rescales the step's own
 * `(NN%)` output into the overall bar band [base, base + span]. `onLine`
 * (when given) sees every non-empty output line before it is logged, for
 * jobs that carry machine-readable progress of their own (the covers job's
 * `COVERS probed=N total=M ...` lines, the verify job's final
 * `VERIFY-SUMMARY ...` line). `okExit` lists non-zero exit codes that are
 * legitimate outcomes rather than failures -- mirror.mjs --verify exits 1
 * when the mirror is incomplete, which is exactly what the verify job must
 * record instead of reporting as an error.
 */
function runStep(key, label, script, args, { optional = false, logKey = key, cancelKeys = [key], base = null, span = null, onLine = null, okExit = [] } = {}) {
  logBoth(key, logKey, `$ node ${script} ${args.join(' ')}`.trim());
  if (cancelKeys.some((k) => cancelled.has(k))) return Promise.reject(new CancelledError());

  return new Promise((resolve, reject) => {
    // windowsHide: without it Windows opens a console window for every child
    // process, so clicking Download flashes a terminal per pipeline step.
    // The output is still read through the pipes below, so nothing is lost.
    //
    // settings.json is re-read on EVERY spawn (BACKLOG 2d): a read per step is
    // negligible, and it is what makes a proxy change apply to future
    // children without a server restart. settings.json -- not the server's
    // inherited shell env -- is the single source of truth for download env.
    const child = spawn(process.execPath, [script, ...args], {
      cwd: process.cwd(),
      env: spawnEnv(process.env, readSettings(REPO)),
      windowsHide: true,
    });
    if (!runningChildren.has(key)) runningChildren.set(key, new Set());
    runningChildren.get(key).add(child);

    let tail = '';
    const onData = (buf) => {
      // Progress lines are rewritten with \r, so split on both.
      for (const line of buf.toString().split(/[\r\n]+/)) {
        if (!line.trim()) continue;
        logBoth(key, logKey, line);
        if (onLine) onLine(line);
        tail = (tail + '\n' + line).slice(-4000);
        if (base !== null) {
          const pct = /\((\d+(?:\.\d+)?)%\)/.exec(line);
          if (pct) setMapStatus(key, { progress: Math.round(base + (Number(pct[1]) / 100) * span) });
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      runningChildren.get(key)?.delete(child);
      if (optional) { logBoth(key, logKey, `${label}: ${err.message} (continuing)`); resolve(); }
      else reject(err);
    });
    child.on('close', (code) => {
      runningChildren.get(key)?.delete(child);
      if (cancelKeys.some((k) => cancelled.has(k))) return reject(new CancelledError());
      if (code === 0 || okExit.includes(code)) return resolve();
      if (optional) { logBoth(key, logKey, `${label}: exit ${code} (continuing)`); return resolve(); }
      reject(new Error(`${label} exited ${code}${tail ? '\n' + tail : ''}`));
    });
  });
}

/**
 * The trailing catalog refresh of an add or remove: a no-flag
 * build-catalog.mjs child, which reads the thumbnail cache into its own
 * snapshot at startup and rewrites BOTH thumbnails-v2.json and catalog.json.
 * Those are exactly the writes the covers-refresh job and the catalog
 * rebuild/update routes make, so the child claims the 'catalog' and 'covers'
 * busy locks for its run -- without them it could overlap a covers refresh
 * and revert, from its stale in-child snapshot, the cover entries that job
 * had refreshed after the child read the cache (the same race the rebuild
 * route's covers-check exists to prevent). When either lock is already held
 * the child is skipped rather than raced: whichever job holds the lock ends
 * by rebuilding catalog.json with map statuses enumerated fresh from disk,
 * so the add/remove this step follows is picked up there (or by the next
 * catalog rebuild); the skip is logged on the map's own log. The check and
 * both claims run synchronously -- no await between them -- so no route can
 * slip a lock in between.
 */
async function refreshCatalogAfterMapOp(key, logKey) {
  const held = ['catalog', 'covers'].filter((res) => busyLocks.has(res));
  if (held.length) {
    addLog(key, 'catalog refresh skipped: '
      + held.map((r) => `${r} busy (${busyLocks.get(r)})`).join(', ')
      + ' — that job ends by rebuilding catalog.json from the current disk state, so this change is picked up there or by the next rebuild');
    await logWarn('catalog-refresh-skip', 'catalog refresh skipped — busy: ' + held.map((r) => `${r} (${busyLocks.get(r)})`).join(', '), { key });
    return;
  }
  tryLock('catalog', 'catalog-refresh');
  tryLock('covers', 'catalog-refresh');
  try {
    await runStep(key, 'catalog', 'src/pipeline/build-catalog.mjs', [], { optional: true, logKey });
  } finally {
    unlock('catalog');
    unlock('covers');
  }
}

async function addMap(key, game, slug, logKey = key, cancelKeys = [key], opts = {}) {
  // Pin images are opt-in (BACKLOG 9, user decision): they are the bulk of
  // the archive, so an add skips fetch-pin-images + optimize unless the
  // caller explicitly asked for media. Symbols/descriptions always come --
  // they ride with fetch-data and cost KBs.
  const media = opts.media !== false;
  const tmp = path.join(ROOT, `.measure-${game}-${slug}.json`);
  try {
    // The global download slot (BACKLOG 11): one acquisition point for every
    // caller -- download-all workers and independent single-map clicks alike
    // wait here when downloadConcurrency is exhausted. Cancelled while
    // queued: the re-check below must fire before any child spawns.
    setMapStatus(key, { status: 'downloading', stage: 'queued — waiting for a download slot', progress: 0 });
    await acquireDownloadSlot();
    if (cancelKeys.some((k) => cancelled.has(k))) throw new CancelledError();
    if (!(await registered(key))) {
      setMapStatus(key, { status: 'downloading', stage: 'measuring extent', progress: 3 });
      const pageUrl = `https://mapgenie.io/${game}/maps/${slug}`;
      await runStep(key, 'measure', 'src/pipeline/measure.mjs', [pageUrl, '--json', tmp], { logKey, cancelKeys, base: 3, span: 2 });
      const entry = JSON.parse(await readFile(tmp, 'utf8'));
      // entry.game/slug/tilePath come from the page's tile pattern, not from
      // the requested URL -- measure only warns on a mismatch, and registering
      // key against another map's identity would make the map show ready while
      // View 404s its tiles. The registry write below never sees this throw.
      if (entry.game !== game || entry.slug !== slug) {
        throw new Error(`measure resolved to ${entry.game}/${entry.slug}, not the requested ${game}/${slug}`);
      }
      let gen = {};
      try { gen = JSON.parse(await readFile(GENERATED, 'utf8')); } catch {}
      gen[key] = entry;
      // Atomic: the registry is the gate `registered()` trusts -- a truncated
      // write here would silently drop every hub-added map on the next boot.
      await writeFileAtomic(GENERATED, JSON.stringify(gen, null, 2));
      logBoth(key, logKey, `registered ${key} (map ${entry.id})`);
    }

    setMapStatus(key, { status: 'downloading', stage: 'downloading tiles', progress: 5 });
    await runStep(key, 'mirror', 'src/pipeline/mirror.mjs', [key], { logKey, cancelKeys, base: 5, span: 65 });

    setMapStatus(key, { status: 'downloading', stage: 'fetching map data', progress: 70 });
    await runStep(key, 'fetch-data', 'src/pipeline/fetch-data.mjs', [key], { logKey, cancelKeys, base: 70, span: 10 });

    if (!media) {
      logBoth(key, logKey, 'pin images skipped (opt-in) — the card\'s "Get images" action fetches them later');
    } else {
      setMapStatus(key, { status: 'downloading', stage: 'fetching pin images', progress: 80 });
      await runStep(key, 'fetch-pin-images', 'src/pipeline/fetch-pin-images.mjs', [key], { optional: true, logKey, cancelKeys, base: 80, span: 10 });

      setMapStatus(key, { status: 'downloading', stage: 'converting pin images to webp', progress: 90 });
      // Pin images are the last files the pipeline downloads, and build-viewer-data
      // prefers <id>.webp when present, so conversion lands here, before the build.
      // okExit [1]: the converter exits 1 only when sharp is missing (a fresh clone
      // has no node_modules -- the one sanctioned dependency is optional) or the map
      // has no media on disk; both are legitimate skips, logged with their reason.
      // Per-file conversion failures never exit non-zero. Earlier failures never
      // reach this step: mirror and fetch-data abort above, and a partial pin fetch
      // (optional: true) still converts what landed -- idempotent, since
      // planConversion never re-encodes an existing .webp, so resumed or
      // re-downloaded maps re-convert nothing. The child's stderr PROGRESS
      // (NN%) lines drive this band now, instead of a static pin at 90.
      await runStep(key, 'optimize-images', 'src/pipeline/optimize-images.mjs', [key], {
        logKey, cancelKeys, okExit: [1], base: 90, span: 5,
        onLine: (line) => {
          const re = /skippedUnsafe=(\d+)/.exec(line);
          if (re && Number(re[1]) > 0) {
            logWarn('optimize-refused', `${re[1]} pin image(s) refused by the conversion ladder (ICC/exif) — originals kept`, { key });
          }
        },
      });
    }

    setMapStatus(key, { status: 'building', stage: 'building overlay', progress: 95 });
    await runStep(key, 'build-viewer-data', 'src/pipeline/build-viewer-data.mjs', [key], { logKey, cancelKeys, base: 95, span: 4 });

    // Pin-driven auto-extension (2026-11-17, the Hyrule void-band miss): the
    // measured rect can end at a void band while real content -- with the
    // site's own pins on it -- continues beyond (Hyrule Castle interiors: 142
    // pins outside a "complete" mirror). measure's pin-driven extent now
    // prevents this at the source, but the signal can still surface here:
    // pins that the map-data API returned only AFTER measure ran (the
    // measured 0-pins transient), and every map registered before the fix.
    // The payload knows both the pins and the rect, so one local read
    // decides: any pin outside the mirrored rect runs the sanctioned
    // extension (extend-rect writes the registry only when all four edges
    // serve), then the resumable mirror delta and a payload rebuild. Once
    // per add; an extend-rect refusal logs and completes the add anyway --
    // the pinsOutside evidence stays in the job log for a human.
    try {
      const payload = JSON.parse(await readFile(path.join(ROOT, 'viewer', 'maps', game, slug, 'overlay.json'), 'utf8'));
      const outside = countPointsOutside(payload.points, payload.rect);
      if (outside > 0) {
        logBoth(key, logKey, `${outside} pin(s) sit outside the mirrored rect — auto-extending (extend-rect + mirror delta)`);
        setMapStatus(key, { status: 'building', stage: `extending rect (${outside} pins outside)`, progress: 96 });
        await runStep(key, 'extend-rect', 'src/pipeline/extend-rect.mjs', [key], { logKey, cancelKeys, base: 96, span: 1 });
        setMapStatus(key, { status: 'downloading', stage: 'downloading the extended rect (delta)', progress: 97 });
        await runStep(key, 'mirror-delta', 'src/pipeline/mirror.mjs', [key], { logKey, cancelKeys, base: 97, span: 2 });
        setMapStatus(key, { status: 'building', stage: 'rebuilding overlay after extension', progress: 99 });
        await runStep(key, 'build-viewer-data', 'src/pipeline/build-viewer-data.mjs', [key], { logKey, cancelKeys, base: 99, span: 1 });
        logBoth(key, logKey, `auto-extended ${key}: the rect now covers every pin`);
      }
    } catch (e) {
      logBoth(key, logKey, `auto-extension check skipped (${e.message})`);
    }

    setMapStatus(key, { status: 'ready', stage: 'ready', progress: 100 });
    logBoth(key, logKey, `done: ${key} is ready`);
    // The download just rewrote the tree the last verify record described, so
    // that record no longer reports this mirror -- a re-download that fixed
    // the flagged tiles must not keep showing the old failing badge. The
    // next Verify re-establishes the record.
    await rm(verifyRecordPath(key), { force: true });
    await refreshCatalogAfterMapOp(key, 'game:' + game);
  } catch (err) {
    if (err instanceof CancelledError) {
      logBoth(key, logKey, `cancelled: ${key}`);
      setMapStatus(key, { status: 'not-added', stage: 'cancelled', progress: 0 });
      return;
    }
    addLog(key, 'ERROR: ' + err.message);
    if (logKey !== key) addLog(logKey, `[${slug}] ERROR: ${err.message}`);
    await logError('map', err, { key, stage: mapStatuses.get(key)?.stage ?? '' });
    setMapStatus(key, { status: 'error', stage: err.message.split('\n')[0].slice(0, 200), progress: 0 });
  } finally {
    releaseDownloadSlot();
    await rm(tmp, { force: true }).catch(() => {});
    runningChildren.delete(key);
  }
}

/**
 * The media lifecycle for a READY map (BACKLOG 9): fetch → convert → rebuild,
 * or delete + rebuild. Both keep the map ready through a cancel -- unlike an
 * add, a cancelled media job must not demote a healthy map. The payload
 * rebuild is what flips the pin image references: build-viewer-data prefers
 * <id>.webp when the file is on disk and falls back to the CDN url when not,
 * so "Get images" and "Remove images" both end by re-running it.
 */
async function addMedia(key, game, slug) {
  const logKey = key, cancelKeys = [key];
  try {
    ensureStatus(key, game, slug);
    setMapStatus(key, { status: 'downloading', stage: 'queued — waiting for a download slot', progress: 0 });
    await acquireDownloadSlot();
    if (cancelKeys.some((k) => cancelled.has(k))) throw new CancelledError();
    setMapStatus(key, { status: 'downloading', stage: 'fetching pin images', progress: 5 });
    await runStep(key, 'fetch-pin-images', 'src/pipeline/fetch-pin-images.mjs', [key], { optional: true, logKey, cancelKeys, base: 5, span: 60 });
    if (cancelKeys.some((k) => cancelled.has(k))) throw new CancelledError();
    setMapStatus(key, { status: 'downloading', stage: 'converting pin images to webp', progress: 70 });
    await runStep(key, 'optimize-images', 'src/pipeline/optimize-images.mjs', [key], {
      logKey, cancelKeys, okExit: [1], base: 70, span: 20,
      onLine: (line) => {
        const re = /skippedUnsafe=(\d+)/.exec(line);
        if (re && Number(re[1]) > 0) {
          logWarn('optimize-refused', `${re[1]} pin image(s) refused by the conversion ladder (ICC/exif) — originals kept`, { key });
        }
      },
    });
    setMapStatus(key, { status: 'building', stage: 'building overlay', progress: 92 });
    await runStep(key, 'build-viewer-data', 'src/pipeline/build-viewer-data.mjs', [key], { logKey, cancelKeys, base: 92, span: 6 });
    setMapStatus(key, { status: 'ready', stage: 'ready', progress: 100 });
    logBoth(key, logKey, `done: pin images downloaded for ${key}`);
    await refreshCatalogAfterMapOp(key, key);
  } catch (err) {
    if (err instanceof CancelledError) {
      logBoth(key, logKey, `cancelled: pin image fetch for ${key} (partial media kept -- re-run continues)`);
      setMapStatus(key, { status: 'ready', stage: 'ready', progress: 100 });
      return;
    }
    addLog(key, 'ERROR: ' + err.message);
    await logError('media', err, { key, stage: mapStatuses.get(key)?.stage ?? '' });
    setMapStatus(key, { status: 'ready', stage: 'media fetch failed — see the log', progress: 100 });
  } finally {
    releaseDownloadSlot();
    runningChildren.delete(key);
  }
}

async function removeMedia(key, game, slug) {
  const logKey = key, cancelKeys = [key];
  try {
    ensureStatus(key, game, slug);
    setMapStatus(key, { status: 'removing', stage: 'removing pin images', progress: 20 });
    await rm(path.join(ROOT, 'media', game, slug), { recursive: true, force: true });
    // The record described conversions of media that is gone.
    await rm(optimizeRecordPath(key), { force: true });
    addLog(key, `removed pin images for ${key}`);
    setMapStatus(key, { status: 'building', stage: 'rebuilding overlay (pins fall back to CDN urls)', progress: 60 });
    await runStep(key, 'build-viewer-data', 'src/pipeline/build-viewer-data.mjs', [key], { logKey, cancelKeys, base: 60, span: 35 });
    setMapStatus(key, { status: 'ready', stage: 'ready', progress: 100 });
    logBoth(key, logKey, `done: pin images removed for ${key} -- the map itself is untouched`);
    await refreshCatalogAfterMapOp(key, key);
  } catch (err) {
    if (err instanceof CancelledError) {
      logBoth(key, logKey, `cancelled: pin image removal for ${key}`);
      setMapStatus(key, { status: 'ready', stage: 'ready', progress: 100 });
      return;
    }
    addLog(key, 'ERROR: ' + err.message);
    await logError('media-remove', err, { key, stage: mapStatuses.get(key)?.stage ?? '' });
    setMapStatus(key, { status: 'ready', stage: 'media removal failed — see the log', progress: 100 });
  } finally {
    runningChildren.delete(key);
  }
}

/**
 * The archive-root move (BACKLOG 11): copy every top-level entry of the
 * current root to the target (resume = skip existing equal-size files),
 * verify the copy by file count + bytes, commit settings.json, write the
 * completion marker into the new tree, and restart the hub via ctl — which
 * re-resolves every path from the new root. The source tree used to be kept
 * forever (open-handle caution); since 2026-11-08 the RESTARTED hub
 * finishes the move on boot (resumeMoveCleanup): it reports the finished
 * move to the reconnected page and deletes the source tree, skipping
 * locked files and reporting anything that survives.
 *
 * server.log is excluded from copy and verify: it is held open by this
 * process, and the new hub starts a fresh one. The restarted hub deletes
 * it with everything else once the old process is gone.
 */
async function runMoveOut(target) {
  const key = 'move-out';
  const isCancelled = () => cancelled.has(key);
  const skip = (full) => full.endsWith(path.join('.state', 'server.log'));
  const sizeDir = async (dir) => {
    let t = 0;
    const list = await readdir(dir, { withFileTypes: true });
    for (const e of list) {
      const full = path.join(dir, e.name);
      if (skip(full)) continue;
      if (e.isDirectory()) t += await sizeDir(full);
      else t += (await stat(full)).size;
    }
    return t;
  };
  const copyDir = async (src, dst, state) => {
    await mkdir(dst, { recursive: true });
    const list = await readdir(src, { withFileTypes: true });
    for (const e of list) {
      if (isCancelled()) throw new CancelledError();
      const s = path.join(src, e.name);
      if (skip(s)) continue;
      const d = path.join(dst, e.name);
      if (e.isDirectory()) await copyDir(s, d, state);
      else {
        const st = await stat(s);
        let doneAlready = false;
        try { doneAlready = (await stat(d)).size === st.size; } catch {}
        if (!doneAlready) await copyFile(s, d);
        state.copied += st.size;
        setMapStatus(key, { progress: Math.min(99, Math.floor((state.copied / state.total) * 100)) });
      }
    }
  };
  const treeStats = async (dir) => {
    let files = 0, bytes = 0;
    const walk = async (d) => {
      const list = await readdir(d, { withFileTypes: true });
      for (const e of list) {
        const full = path.join(d, e.name);
        if (skip(full)) continue;
        if (e.isDirectory()) await walk(full);
        else { files++; bytes += (await stat(full)).size; }
      }
    };
    await walk(dir);
    return { files, bytes };
  };
  try {
    setMapStatus(key, { status: 'building', stage: 'measuring the archive', progress: 0 });
    const state = { copied: 0, total: (await sizeDir(ROOT)) || 1 };
    addLog(key, `moving ${state.total} bytes`);
    const topEntries = await readdir(ROOT, { withFileTypes: true });
    for (const e of topEntries) {
      if (isCancelled()) throw new CancelledError();
      await copyDir(path.join(ROOT, e.name), path.join(target, e.name), state);
    }
    setMapStatus(key, { status: 'building', stage: 'verifying the copy', progress: 99 });
    const srcStats = await treeStats(ROOT);
    const dstStats = await treeStats(target);
    if (srcStats.files !== dstStats.files || srcStats.bytes !== dstStats.bytes) {
      throw new Error(`copy verification failed: source ${srcStats.files} files/${srcStats.bytes} B vs target ${dstStats.files}/${dstStats.bytes}`);
    }
    const current = readSettings(REPO);
    await writeFileAtomic(SETTINGS_FILE, JSON.stringify({ ...current, dataDir: target }, null, 2) + '\n');
    // The completion marker: the RESTARTED hub reads this on boot, reports
    // the finished move to the reconnected page, and deletes the source
    // tree. This process cannot do either -- its in-memory status dies with
    // it and the source holds its own open handles; the new process has
    // neither problem (2026-11-08: the old copy was kept forever before).
    await mkdir(path.join(target, '.state'), { recursive: true });
    await writeFileAtomic(path.join(target, '.state', 'move-complete.json'), JSON.stringify({
      from: ROOT, files: srcStats.files, bytes: srcStats.bytes, at: new Date().toISOString(),
    }) + '\n');
    addLog(key, `archive copied and verified (${srcStats.files} files, ${srcStats.bytes} bytes); settings switched — restarting the hub`);
    setMapStatus(key, { status: 'building', stage: 'archive moved — restarting the hub', progress: 100 });
    const child = spawn(process.execPath, ['src/scripts/ctl.mjs', 'restart'], { cwd: REPO, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    // The response for this job's start went out long ago; give the SSE/log a
    // moment, then the old process must die for the paths to re-resolve.
    setTimeout(() => process.exit(0), 2000);
  } catch (err) {
    if (err instanceof CancelledError) {
      addLog(key, 'cancelled: archive move stopped — the partial copy at the target is resumable, the source is untouched');
      setMapStatus(key, { status: 'not-added', stage: 'move cancelled', progress: 0 });
    } else {
      addLog(key, 'ERROR: ' + err.message);
      await logError('archive-move', err, { key });
      setMapStatus(key, { status: 'error', stage: err.message.slice(0, 200), progress: 0 });
    }
  } finally {
    runningChildren.delete(key);
    unlock('move-out');
  }
}

// True while the boot-time cleanup of a previous move's source tree runs;
// the output-dir route refuses a new move until it is done.
let moveCleanupRunning = false;

/**
 * Boot-time completion of the archive move (2026-11-08): the mover wrote
 * `.state/move-complete.json` into the NEW tree before restarting. This
 * process booted with the new root, so the copy is already verified and the
 * settings committed -- what remains is telling the reconnected page the
 * move finished, and deleting the source tree (the old "kept until you
 * delete it" posture, retired on the user's explicit ask). Safety gates:
 * the marker must name an absolute source that does not overlap the current
 * root; deletion is best-effort with locked files SKIPPED and reported
 * (Windows open handles), never fatal. The marker is consumed first, so a
 * crash mid-deletion degrades into a leftover partial tree, never into a
 * repeated delete of a live root.
 */
async function resumeMoveCleanup() {
  const key = 'move-out';
  const markerPath = path.join(ROOT, '.state', 'move-complete.json');
  let marker;
  try { marker = JSON.parse(await readFile(markerPath, 'utf8')); } catch { return; }
  await rm(markerPath, { force: true });
  const from = typeof marker?.from === 'string' ? path.resolve(marker.from) : null;
  const total = { files: Number(marker?.files) || 1, bytes: Number(marker?.bytes) || 1 };
  ensureStatus(key, 'settings', null);
  if (!from || !path.isAbsolute(from) || from === ROOT
      || from.startsWith(ROOT + path.sep) || ROOT.startsWith(from + path.sep)) {
    addLog(key, 'cleanup skipped: the recorded source is missing or overlaps the current archive root');
    return;
  }
  // A move's source always exists at cleanup time; a nonexistent "from"
  // means the marker was corrupt (measured 2026-11-08: an escaping-mangled
  // path resolved to nowhere and the naive pass reported a false "deleted").
  // Refuse rather than report success against a tree that was never there.
  try { await stat(from); } catch {
    addLog(key, `cleanup skipped: the recorded source does not exist (${from}) — nothing was deleted`);
    return;
  }
  moveCleanupRunning = true;
  setMapStatus(key, { status: 'building', stage: `deleting the old archive at ${from}`, progress: 0 });
  addLog(key, `move complete — deleting the old copy at ${from}`);
  let deletedFiles = 0, deletedBytes = 0;
  const failed = [];
  const del = async (dir) => {
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); }
    catch { failed.push(dir); return; }
    for (const e of list) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await del(full);
        try { await rm(full, { recursive: true }); } catch { failed.push(full); }
      } else {
        try {
          const st = await stat(full);
          await rm(full);
          deletedFiles++; deletedBytes += st.size;
          setMapStatus(key, { progress: Math.min(99, Math.floor((deletedBytes / total.bytes) * 100)) });
        } catch { failed.push(full); }
      }
    }
  };
  try { await del(from); await rm(from, { recursive: true, force: true }); } catch { /* final sweep below decides */ }
  let remains = true;
  try { await stat(from); } catch { remains = false; }
  if (remains) {
    await logWarn('move-cleanup', `old archive deletion incomplete — locked files remain at ${from}`, { key });
    addLog(key, `old archive partially deleted (${deletedFiles} files gone) — locked files remain at ${from}; delete them manually once no process holds them`);
    setMapStatus(key, { status: 'ready', stage: `archive moved — old copy PARTIALLY deleted, remains at ${from}`, progress: 100 });
  } else {
    addLog(key, `old archive deleted (${deletedFiles} files) — the move is fully complete`);
    setMapStatus(key, { status: 'ready', stage: 'archive moved — old copy deleted', progress: 100 });
  }
  moveCleanupRunning = false;
}

async function removeMap(key, game, slug, opts = {}) {
  // keepMedia (user-reported, 2026-11-07): a Re-download (readd = remove +
  // add) used to delete the pin images too, so refreshing a map without the
  // opt-in checkbox silently discarded 100+ MB of media the user already
  // had. Only the explicit Remove action deletes media now; the optimize
  // record stays with it (it still describes reality).
  const keepMedia = opts.keepMedia === true;
  try {
    setMapStatus(key, { status: 'removing', stage: 'removing local data', progress: 50 });
    for (const rel of [
      `viewer/maps/${game}/${slug}`,
      `tiles/${game}/${slug}`,
      `data/${game}/${slug}`,
    ]) {
      await rm(path.join(ROOT, rel), { recursive: true, force: true });
    }
    if (!keepMedia) await rm(path.join(ROOT, 'media', game, slug), { recursive: true, force: true });
    addLog(key, keepMedia
      ? `removed map data for ${key} (pin images kept)`
      : `removed local data for ${key}`);
    // The record described a tree that no longer exists; drop it so
    // /api/verify stops serving a verify outcome for a removed map.
    await rm(verifyRecordPath(key), { force: true });
    // Same for the optimize record: it reports WebP savings for media that
    // is gone, so a removed map must not keep showing it.
    if (!keepMedia) await rm(optimizeRecordPath(key), { force: true });
    await refreshCatalogAfterMapOp(key, key);
    setMapStatus(key, { status: 'not-added', stage: 'removed', progress: 0 });
  } catch (err) {
    addLog(key, 'ERROR: ' + err.message);
    setMapStatus(key, { status: 'error', stage: err.message.slice(0, 200), progress: 0 });
  } finally {
    runningChildren.delete(key);
  }
}

/** Download every not-ready map of a game (opt-in media), N maps at a time
 *  (BACKLOG 11: settings.json downloadConcurrency, capped 1..2; default 1 =
 *  the historical sequential behavior). Workers pull from a shared index;
 *  the per-map busy locks stay the only collision guard. */
async function addAll(game, slugs, jobKey, opts = {}) {
  const concurrency = Math.max(1, Math.min(slugs.length, readSettings(REPO).downloadConcurrency));
  let done = 0;
  let index = 0;
  try {
    if (concurrency > 1) addLog(jobKey, `download-all: ${concurrency} maps in parallel`);
    const worker = async () => {
      while (!cancelled.has(jobKey)) {
        const i = index;
        if (i >= slugs.length) return;
        index++;
        const slug = slugs[i];
        const key = `${game}/${slug}`;
        // A previous Cancel left this key flagged; a fresh run must clear it.
        cancelled.delete(key);
        // One in-flight operation per map (BACKLOG 2c): if a single-map action
        // slipped in between the route's conflict check and this loop, skip the
        // map rather than race it -- the queue continues with the rest.
        if (!tryLock(key, 'add')) {
          addLog(jobKey, `skipped ${key}: busy (${busyLocks.get(key)})`);
          continue;
        }
        ensureStatus(key, game, slug);
        setMapStatus(key, { status: 'downloading', stage: 'queued', progress: 0 });
        addLog(jobKey, `--- ${key} (${i + 1}/${slugs.length}) ---`);
        try {
          await addMap(key, game, slug, jobKey, [key, jobKey], opts);
          done++;
        } finally {
          unlock(key);
          runningChildren.delete(key);
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (cancelled.has(jobKey)) {
      addLog(jobKey, `cancelled download-all for ${game} (${done}/${slugs.length} finished)`);
      setMapStatus(jobKey, { status: 'not-added', stage: 'cancelled', progress: 0 });
    } else {
      addLog(jobKey, `download-all complete for ${game}: ${done} maps`);
      setMapStatus(jobKey, { status: 'ready', stage: 'ready', progress: 100 });
    }
  } catch (err) {
    addLog(jobKey, 'ERROR: ' + err.message);
    await logError('download-all', err, { key: jobKey });
    setMapStatus(jobKey, { status: 'error', stage: err.message.slice(0, 200), progress: 0 });
  } finally {
    cancelled.delete(jobKey);
    runningChildren.delete(jobKey);
    unlock(jobKey);
  }
}

// Verify records (BACKLOG 2c): one JSON file per map under out/.state/verify/,
// written when a verify job finishes and removed when an add/remove completes
// over the tree the record described -- a record only ever reports the tree as
// it stood at checkedAt. The filename is the map key with '/' flattened to
// '__' -- slugs are hyphenated, so '__' round-trips losslessly.
const VERIFY_DIR = path.join(ROOT, '.state', 'verify');

function verifyRecordPath(key) {
  return path.join(VERIFY_DIR, key.replaceAll('/', '__') + '.json');
}

// Same convention, written by optimize-images.mjs itself: one record per
// processed map carrying that run's conversion numbers.
const OPTIMIZE_DIR = path.join(ROOT, '.state', 'optimize');

function optimizeRecordPath(key) {
  return path.join(OPTIMIZE_DIR, key.replaceAll('/', '__') + '.json');
}

/** Parse one `VERIFY-SUMMARY expected=.. present=.. missing=.. sizeMismatch=..` line. */
function parseVerifySummary(line) {
  const m = /^VERIFY-SUMMARY expected=(\d+) present=(\d+) missing=(\d+) sizeMismatch=(\d+)\s*$/.exec(line.trim());
  if (!m) return null;
  return { expected: Number(m[1]), present: Number(m[2]), missing: Number(m[3]), sizeMismatch: Number(m[4]) };
}

// Verify fan-out bound (BACKLOG 2c): every accepted verify job ends in
// `mirror --verify` children -- the drawer's 'Verify all ready' fires one
// POST per ready game, so without a bound a many-game click would launch one
// concurrent full-tree scan per game at once. Each game job is already
// sequential over its maps; this semaphore additionally bounds how many
// verify children run AT ALL, wherever they were queued from (per-map clicks
// included). Excess jobs park in FIFO order holding their map/game locks,
// visible as 'queued' rows, and proceed as slots free -- the queue lives in
// the server's job rows, so it survives a page reload, and a parked job
// still honours Cancel (the cancelled flag is re-checked once its slot
// lands). Two at a time keeps a disk busy without thrashing it; jobs are
// I/O-bound reads, so this bounds the scan concurrency, not correctness.
const VERIFY_SLOTS = 2;
let verifySlotsBusy = 0;
const verifySlotQueue = [];

function acquireVerifySlot() {
  if (verifySlotsBusy < VERIFY_SLOTS) { verifySlotsBusy++; return Promise.resolve(); }
  return new Promise((resolve) => verifySlotQueue.push(resolve));
}

/** Hand the slot to the next queued job, or give it back when none waits. */
function releaseVerifySlot() {
  const next = verifySlotQueue.shift();
  if (next) next();
  else verifySlotsBusy = Math.max(0, verifySlotsBusy - 1);
}

/**
 * One map's verify job (BACKLOG 2c): `mirror.mjs --verify <key>` -- disk vs
 * manifest, no network, so it is fast -- streamed on the map's own status row;
 * the child's `(NN%)` verify line drives the row's progress band. The child
 * exits 1 when the mirror is incomplete: a legitimate verify outcome, not a
 * job error, hence okExit [1]. The record is parsed from the final
 * VERIFY-SUMMARY line and written atomically for GET /api/verify; a verify
 * that could not complete writes no record, and a failed or cancelled verify
 * leaves the map ready -- verify is read-only, so it must not demote a
 * healthy map to 'error'. The lock on the map key is held by the caller, and
 * the run itself waits for a verify slot (VERIFY_SLOTS above): while queued
 * the row reads 'queued -- waiting for a verify slot'.
 */
async function verifyMap(key, game, slug, logKey = key, cancelKeys = [key]) {
  let summaryLine = null;
  try {
    ensureStatus(key, game, slug);
    setMapStatus(key, { status: 'verifying', stage: 'queued — waiting for a verify slot', progress: 0 });
    await acquireVerifySlot();
    // The slot can land long after the job was cancelled -- re-check here so
    // a cancelled job never spawns a child it already gave up on.
    if (cancelKeys.some((k) => cancelled.has(k))) throw new CancelledError();
    setMapStatus(key, { status: 'verifying', stage: 'verifying tiles on disk', progress: 0 });
    await runStep(key, 'verify', 'src/pipeline/mirror.mjs', ['--verify', key], {
      logKey, cancelKeys, okExit: [1], base: 0, span: 100,
      onLine: (line) => {
        if (line.startsWith('VERIFY-SUMMARY ')) summaryLine = line;
        // BACKLOG 11: an under-measured rect announces itself (the fix is
        // extend-rect.mjs + a resumable delta) -- worth the error log, the
        // user's report of exactly this pattern is what found it.
        const extent = /^VERIFY-EXTENT pinsOutside=(\d+)/.exec(line);
        if (extent && Number(extent[1]) > 0) {
          logWarn('verify-extent', `${extent[1]} pins beyond the mirror rect — regions will be void; run extend-rect.mjs ${key}`, { key });
        }
      },
    });
    if (!summaryLine) throw new Error('mirror --verify printed no VERIFY-SUMMARY line');
    const counts = parseVerifySummary(summaryLine);
    if (!counts) throw new Error('unparseable VERIFY-SUMMARY line: ' + summaryLine.trim());
    const record = {
      ok: counts.missing === 0 && counts.sizeMismatch === 0,
      checkedAt: new Date().toISOString(),
      ...counts,
    };
    await mkdir(VERIFY_DIR, { recursive: true });
    await writeFileAtomic(verifyRecordPath(key), JSON.stringify(record, null, 2) + '\n');
    logBoth(key, logKey, record.ok
      ? `verified: ${record.present}/${record.expected} tiles ok`
      : `verify found gaps: ${record.missing} missing, ${record.sizeMismatch} size mismatch — re-download to fix`);
    setMapStatus(key, { status: 'ready', stage: record.ok ? 'verified' : 'verify found gaps', progress: 100 });
  } catch (err) {
    if (err instanceof CancelledError) {
      logBoth(key, logKey, `cancelled: verify ${key}`);
      setMapStatus(key, { status: 'ready', stage: 'verify cancelled', progress: 100 });
      return;
    }
    addLog(key, 'ERROR: ' + err.message);
    if (logKey !== key) addLog(logKey, `[${slug}] ERROR: ${err.message}`);
    await logError('verify', err, { key, stage: mapStatuses.get(key)?.stage ?? '' });
    setMapStatus(key, { status: 'ready', stage: 'verify failed — see the log', progress: 100 });
  } finally {
    releaseVerifySlot();
    runningChildren.delete(key);
  }
}

/** Verify every ready map of a game, N at a time (capped by VERIFY_SLOTS),
 *  cancellable (BACKLOG 2c + 11). */
async function verifyGame(game, slugs, jobKey) {
  const concurrency = Math.max(1, Math.min(slugs.length, readSettings(REPO).downloadConcurrency));
  let done = 0;
  let index = 0;
  try {
    const worker = async () => {
      while (!cancelled.has(jobKey)) {
        const i = index;
        if (i >= slugs.length) return;
        index++;
        const slug = slugs[i];
        const key = `${game}/${slug}`;
        cancelled.delete(key);
        if (!tryLock(key, 'verify')) {
          addLog(jobKey, `skipped ${key}: busy (${busyLocks.get(key)})`);
          continue;
        }
        ensureStatus(key, game, slug);
        setMapStatus(key, { status: 'verifying', stage: 'queued', progress: 0 });
        addLog(jobKey, `--- verify ${key} (${i + 1}/${slugs.length}) ---`);
        try {
          await verifyMap(key, game, slug, jobKey, [key, jobKey]);
          done++;
        } finally {
          unlock(key);
          runningChildren.delete(key);
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (cancelled.has(jobKey)) {
      addLog(jobKey, `cancelled verify-all for ${game} (${done}/${slugs.length} finished)`);
      setMapStatus(jobKey, { status: 'not-added', stage: 'verify cancelled', progress: 0 });
    } else {
      addLog(jobKey, `verify-all complete for ${game}: ${done} maps — per-map outcomes in the row badges`);
      setMapStatus(jobKey, { status: 'ready', stage: 'verify complete', progress: 100 });
    }
  } catch (err) {
    addLog(jobKey, 'ERROR: ' + err.message);
    await logError('verify-all', err, { key: jobKey });
    setMapStatus(jobKey, { status: 'error', stage: err.message.slice(0, 200), progress: 0 });
  } finally {
    cancelled.delete(jobKey);
    runningChildren.delete(jobKey);
    unlock(jobKey);
  }
}

/**
 * One map-scoped operation under the lock the route claimed. This finally is
 * the lock's only release point, so the four actions can never overlap on one
 * key -- and 'readd' (redownload) holds a single lock across its remove-then-
 * add halves, so a verify cannot slip between them (BACKLOG 2c).
 */
async function runMapOp(key, game, slug, action, opts = {}) {
  try {
    if (action === 'add') await addMap(key, game, slug, key, [key], opts);
    else if (action === 'remove') await removeMap(key, game, slug);
    else if (action === 'readd') {
      // A refresh keeps the pin images: a lean re-add must not silently
      // discard the media the user already downloaded (user-reported,
      // 2026-11-07). A media:true re-add resumes over the kept files.
      await removeMap(key, game, slug, { keepMedia: true });
      await addMap(key, game, slug, key, [key], opts);
    } else if (action === 'verify') await verifyMap(key, game, slug);
    else if (action === 'media') await addMedia(key, game, slug);
    else if (action === 'removemedia') await removeMedia(key, game, slug);
  } finally {
    unlock(key);
    runningChildren.delete(key);
    storageCache.invalidate();
  }
}

/**
 * The online catalog update job (BACKLOG 2a): one build-catalog.mjs child with
 * no flag -- today's online behavior -- streamed on the 'catalog-update' log
 * key. The 'catalog' busy lock was claimed by the route and is released only
 * here, when the child is actually done. The final counts are logged (not
 * only in the 202-less response) so the drawer and the gate can read them
 * from the job's logs[] via /api/status.
 */
async function runCatalogUpdate() {
  try {
    await runStep('catalog-update', 'update', 'src/pipeline/build-catalog.mjs', [], { logKey: 'catalog-update' });
    const catalog = await readCatalog();
    const games = catalog.games.length;
    const maps = catalog.games.reduce((a, g) => a + g.maps.length, 0);
    setMapStatus('catalog-update', { status: 'ready', stage: 'updated', progress: 100 });
    logBoth('catalog-update', 'catalog-update', `update complete: ${games} games, ${maps} maps`);
  } catch (err) {
    if (err instanceof CancelledError) {
      logBoth('catalog-update', 'catalog-update', 'cancelled: catalog update');
      setMapStatus('catalog-update', { status: 'not-added', stage: 'cancelled', progress: 0 });
      return;
    }
    addLog('catalog-update', 'ERROR: ' + err.message);
    await logError('catalog-update', err, { key: 'catalog-update' });
    setMapStatus('catalog-update', { status: 'error', stage: err.message.split('\n')[0].slice(0, 200), progress: 0 });
  } finally {
    runningChildren.delete('catalog-update');
    mapStatuses.delete('catalog-update');   // terminal one-shot job, like covers
    unlock('catalog');
  }
}

/**
 * The cover refresh job (BACKLOG 2b): one `build-catalog.mjs --covers` child
 * streamed on the 'covers-refresh' log key, under the 'covers' busy lock the
 * route claimed. The child probes sequentially and prints
 * `COVERS probed=N total=M refreshed=.. kept=.. failed=..` per game; the
 * newest line drives this job's /api/status row (stage carries probed/total,
 * progress the percentage) and remembers how far the run got. On cancel the
 * child is killed mid-probe, so the partial result is whatever it already
 * rewrote into thumbnails-v2.json (it writes after every game, atomically);
 * when at least one probe completed, the OFFLINE catalog rebuild runs as a
 * second child so catalog.json reflects the partial cache -- the
 * cancelled-after-first-probe rule. The cancelled flag is cleared before that
 * rebuild spawn: it is the very flag that rejected the killed child, and left
 * set it would reject the rebuild child instantly.
 */
async function runCoversRefresh() {
  const key = 'covers-refresh';
  let last = null;
  try {
    await runStep(key, 'covers', 'src/pipeline/build-catalog.mjs', ['--covers'], {
      logKey: key,
      onLine: (line) => {
        const m = /^COVERS probed=(\d+) total=(\d+) refreshed=(\d+) kept=(\d+) failed=(\d+)/.exec(line);
        if (!m) return;
        last = { probed: Number(m[1]), total: Number(m[2]), refreshed: Number(m[3]), kept: Number(m[4]), failed: Number(m[5]) };
        setMapStatus(key, {
          stage: `probing covers ${last.probed}/${last.total}`,
          progress: last.total ? Math.round((last.probed / last.total) * 100) : 0,
        });
      },
    });
    const summary = (mapStatuses.get(key)?.logs ?? []).filter((l) => l.startsWith('COVERS-SUMMARY ')).pop();
    setMapStatus(key, { status: 'ready', stage: 'refreshed', progress: 100 });
    logBoth(key, key, summary ? `covers refresh complete: ${summary.slice('COVERS-SUMMARY '.length)}` : 'covers refresh complete');
  } catch (err) {
    if (err instanceof CancelledError) {
      if (last && last.probed >= 1) {
        addLog(key, `cancelled after ${last.probed}/${last.total} probes -- partial covers kept, rebuilding the catalog from the cache`);
        cancelled.delete(key);
        try {
          await runStep(key, 'rebuild', 'src/pipeline/build-catalog.mjs', ['--offline'], { logKey: key });
          addLog(key, `covers refresh cancelled: probed=${last.probed} refreshed=${last.refreshed} kept=${last.kept} failed=${last.failed} (partial; catalog rebuilt)`);
        } catch (rebuildErr) {
          addLog(key, 'ERROR: ' + rebuildErr.message);
          await logError('covers-refresh', rebuildErr, { key });
        }
      } else {
        addLog(key, 'covers refresh cancelled before any probe completed -- nothing written');
      }
      setMapStatus(key, { status: 'not-added', stage: 'cancelled', progress: 0 });
      return;
    }
    addLog(key, 'ERROR: ' + err.message);
    await logError('covers-refresh', err, { key });
    setMapStatus(key, { status: 'error', stage: err.message.split('\n')[0].slice(0, 200), progress: 0 });
  } finally {
    // A terminal one-shot job leaves /api/status: the row is deleted instead
    // of sitting on 'cancelled'/'ready' forever, so pollers see the job is
    // over by its absence (the drawer keeps its own last snapshot of the row
    // for the outcome text, and the SSE log stream carried the detail live).
    mapStatuses.delete(key);
    runningChildren.delete(key);
    cancelled.delete(key);
    unlock('covers');
  }
}

async function readCatalog() {
  return JSON.parse(await readFile(path.join(ROOT, 'viewer/catalog.json'), 'utf8'));
}

/** Read one request body as a UTF-8 string, bounded (API bodies are tiny). */
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// The proxy validator (BACKLOG 2d): one real HTTPS fetch through the candidate
// proxy, in its own child process -- which keeps the written invariant that
// the server process itself never fetches upstream. It exits 0 only on
// HTTP 200; anything else prints the cause (e.g. ECONNREFUSED, a non-200
// status) to stderr so the 400 body can name it loudly.
//
// The exit deliberately waits 50 ms past the settled fetch: process.exit()
// straight out of a fetch continuation asserts in libuv on Windows
// (async.c, UV_HANDLE_CLOSING -- measured 2026-11-03, Node 24) while undici
// still holds live handles; draining the body and letting the loop settle
// first is the reproducible clean path.
const PROBE_SOURCE = `
  const run = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('the probe fetch did not finish in 15s')), 15000);
    try {
      const r = await fetch('https://tiles.mapgenie.io/', { signal: controller.signal });
      clearTimeout(timer);
      try { await r.arrayBuffer(); } catch {}
      if (r.status === 200) return null;
      return 'upstream answered HTTP ' + r.status + ' through the proxy';
    } catch (e) {
      clearTimeout(timer);
      const cause = e.cause || e;
      const base = (cause && (cause.code || cause.message)) || e.message || String(e);
      return e.name === 'AbortError' ? base + ' (timed out)' : base;
    }
  };
  run().then((failure) => {
    if (failure) console.error(failure);
    setTimeout(() => process.exit(failure ? 1 : 0), 50);
  });
`;

/** Run the probe with the candidate proxy. Resolves null on success, else the failure reason. */
function probeProxy(candidate) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', PROBE_SOURCE], {
      cwd: REPO,
      env: spawnEnv(process.env, { proxy: candidate }),
      windowsHide: true,
      timeout: 20000,
    });
    let tail = '';
    let settled = false;
    const onData = (buf) => { tail = (tail + '\n' + buf.toString().trim()).slice(-500); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const finish = (failure) => {
      if (settled) return;
      settled = true;
      const reason = tail.trim();
      resolve(failure ? (reason ? failure + ': ' + reason : failure) : null);
    };
    child.on('error', (err) => finish(err.message));
    child.on('close', (code) => finish(code === 0
      ? null
      : 'the probe fetch did not reach tiles.mapgenie.io with HTTP 200'));
  });
}

async function handleApi(req, res, pathname) {
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(body));
    return true;
  };

  if (pathname === '/api/catalog' && req.method === 'GET') {
    try {
      const catalog = await readFile(path.join(ROOT, 'viewer/catalog.json'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(catalog);
    } catch {
      json(404, { error: 'catalog not built' });
    }
    return true;
  }

  // Rebuild the catalog from the on-disk caches -- offline, provably zero
  // requests (BACKLOG 2a). Child output streams on /api/logs/catalog; the
  // busy lock keeps a second rebuild (or a future online update) from
  // overlapping this one.
  if (pathname === '/api/catalog/rebuild' && req.method === 'POST') {
    // The covers job ends by rewriting catalog.json from the refreshed
    // thumbnail cache (BACKLOG 2b); a rebuild racing it would race that
    // write, so the two locks answer 409 against each other.
    if (busyLocks.has('covers')) return json(409, { error: 'busy', current: busyLocks.get('covers') });
    if (!tryLock('catalog', 'rebuild')) {
      return json(409, { error: 'busy', current: busyLocks.get('catalog') });
    }
    ensureStatus('catalog', 'catalog', null);
    setMapStatus('catalog', { status: 'building', stage: 'rebuilding catalog', progress: 0 });
    try {
      await runStep('catalog', 'rebuild', 'src/pipeline/build-catalog.mjs', ['--offline']);

      // The child prints `SOURCES sitemap=<age> maps-api=<age> thumbnails=<age>`
      // after building; take the newest such log line as the ages payload.
      const sourcesLine = (mapStatuses.get('catalog')?.logs ?? [])
        .filter((line) => line.startsWith('SOURCES '))
        .pop();
      const sources = {};
      if (sourcesLine) {
        for (const pair of sourcesLine.slice('SOURCES '.length).trim().split(/\s+/)) {
          const eq = pair.indexOf('=');
          if (eq > 0) sources[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
      }

      const catalog = await readCatalog();
      const games = catalog.games.length;
      const maps = catalog.games.reduce((a, g) => a + g.maps.length, 0);
      setMapStatus('catalog', { status: 'ready', stage: 'rebuilt', progress: 100 });
      addLog('catalog', `rebuild complete: ${games} games, ${maps} maps`);
      return json(200, { games, maps, sources });
    } catch (err) {
      addLog('catalog', 'ERROR: ' + err.message);
      await logError('catalog-rebuild', err, { key: 'catalog' });
      setMapStatus('catalog', { status: 'error', stage: err.message.split('\n')[0].slice(0, 200), progress: 0 });
      return json(500, { error: err.message.split('\n')[0] });
    } finally {
      unlock('catalog');
    }
  }

  // Online catalog update (BACKLOG 2a): build-catalog.mjs with no flag, i.e.
  // today's behavior -- the sitemap and maps API re-fetched per their 6h
  // caches, missing covers re-probed -- which takes minutes, so unlike the
  // offline rebuild this is a JOB, not an inline await: the route claims the
  // shared 'catalog' busy lock (a second update or an offline rebuild 409s
  // against it), starts the job under key 'catalog-update' whose logs stream
  // on /api/logs/catalog-update, and answers 202 at once. The drawer follows
  // the job's /api/status row (status/stage/progress) like a map row.
  if (pathname === '/api/catalog/update' && req.method === 'POST') {
    if (busyLocks.has('covers')) return json(409, { error: 'busy', current: busyLocks.get('covers') });
    if (!tryLock('catalog', 'update')) {
      return json(409, { error: 'busy', current: busyLocks.get('catalog') });
    }
    ensureStatus('catalog-update', 'catalog', null);
    cancelled.delete('catalog-update');
    setMapStatus('catalog-update', { status: 'building', stage: 'updating catalog (online)', progress: 0 });
    addLog('catalog-update', 'online catalog update queued');
    runCatalogUpdate();
    return json(202, { started: true, key: 'catalog-update' });
  }

  // Cover refresh (BACKLOG 2b): a minutes-long job (263 games at 150 ms
  // pacing) under the 'covers' busy lock, mutually exclusive with the catalog
  // routes in both directions -- the refresh ends by rewriting catalog.json
  // from the refreshed thumbnail cache. Cancellation goes through the same
  // cancelKey machinery as every job: the SIGTERM kills the probing child
  // (its per-game atomic cache writes keep the partial result), and the job
  // decides from the last progress line whether to spend an offline rebuild
  // (finished, or cancelled after >= 1 probe) or to write nothing at all.
  if (pathname === '/api/covers/refresh' && req.method === 'POST') {
    if (busyLocks.has('catalog')) return json(409, { error: 'busy', current: busyLocks.get('catalog') });
    if (!tryLock('covers', 'covers-refresh')) {
      return json(409, { error: 'busy', current: busyLocks.get('covers') });
    }
    ensureStatus('covers-refresh', 'covers', null);
    cancelled.delete('covers-refresh');
    setMapStatus('covers-refresh', { status: 'downloading', stage: 'starting cover refresh', progress: 0 });
    addLog('covers-refresh', 'cover refresh queued');
    runCoversRefresh();
    return json(202, { started: true, key: 'covers-refresh' });
  }

  // Cancel accepts both spellings of the job's path: /api/covers/refresh/cancel
  // (cancel appended to the start path, the same shape as /api/maps/<key>/cancel)
  // and the shorter /api/covers/cancel.
  if (/^\/api\/covers\/(refresh\/)?cancel$/.test(pathname) && req.method === 'POST') {
    // The covers lock is held by exactly one job kind, so its label identifies it.
    if (busyLocks.get('covers') !== 'covers-refresh') return json(409, { error: 'no cover refresh running' });
    cancelKey('covers-refresh');
    addLog('covers-refresh', 'cancel requested');
    return json(202, { cancelled: true, key: 'covers-refresh' });
  }

  // Persistent failure log: /api/errors?limit=200, DELETE clears it.
  if (pathname === '/api/errors') {
    if (req.method === 'GET') {
      const qi = req.url.indexOf('limit=');
      const limit = qi >= 0 ? Number(req.url.slice(qi + 6).split('&')[0]) : 200;
      return json(200, { errors: await readErrors(Number.isFinite(limit) ? limit : 200) });
    }
    if (req.method === 'DELETE') {
      await clearErrors();
      return json(200, { cleared: true });
    }
  }

  // Downloader proxy setting (BACKLOG 2d). settings.json is the single source
  // of truth for spawned-download env: runStep re-reads it on every spawn, so
  // a save here reaches future children without a server restart. POST
  // validates first -- one real fetch through the candidate proxy in a child
  // process -- and a failed validation answers 400 with the child's reason and
  // saves nothing. Clearing (DELETE, or an empty proxy) never needs
  // validation: direct is always valid.
  if (pathname === '/api/settings') {
    if (req.method === 'GET') {
      return json(200, { ...readSettings(REPO), root: ROOT });
    }

    // Reset the proxy only; the other settings survive a clear.
    if (req.method === 'DELETE') {
      const current = readSettings(REPO);
      await writeFileAtomic(SETTINGS_FILE, JSON.stringify({ ...current, proxy: null }, null, 2) + '\n');
      return json(200, { saved: true, proxy: null });
    }

    // Merge semantics (BACKLOG 11): each present field updates, absent
    // fields keep their value. The proxy keeps its validate-before-save
    // flow; downloadConcurrency/errorLog validate shape only. dataDir is
    // deliberately NOT settable here -- it moves through the dedicated
    // output-dir endpoint, which copies and verifies before committing.
    if (req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch {
        return json(400, { error: 'expected a JSON body: { "proxy": "http://host:port" }' });
      }
      const current = readSettings(REPO);
      const next = {
        proxy: current.proxy,
        downloadConcurrency: current.downloadConcurrency,
        errorLog: current.errorLog,
        dataDir: current.dataDir,
      };
      let candidateProxy;
      if (body?.proxy !== undefined) {
        const raw = body.proxy;
        if (raw !== null && typeof raw !== 'string') {
          return json(400, { error: 'proxy must be a string like http://host:port, or empty to clear' });
        }
        const candidate = typeof raw === 'string' ? raw.trim() : '';
        if (/^socks5h?:\/\//i.test(candidate)) {
          return json(400, {
            error: "socks5:// is not usable: Node's downloader cannot use SOCKS without a dependency. "
              + 'If this endpoint also serves HTTP on the same port (v2ray/xray typically do), enter http://host:port.',
          });
        }
        next.proxy = candidate || null;   // empty clears; clearing never needs a probe
        if (candidate) candidateProxy = candidate;
      }
      if (body?.downloadConcurrency !== undefined) {
        const n = Number(body.downloadConcurrency);
        if (!Number.isInteger(n) || n < 1 || n > 2) {
          return json(400, { error: 'downloadConcurrency must be an integer between 1 and 2' });
        }
        next.downloadConcurrency = n;
      }
      if (body?.errorLog !== undefined) {
        if (typeof body.errorLog !== 'boolean') {
          return json(400, { error: 'errorLog must be a boolean' });
        }
        next.errorLog = body.errorLog;
      }
      if (candidateProxy) {
        // One validation at a time: a probe takes up to 20s, and two racing
        // saves would let the later one overwrite the earlier one's validated
        // value with an unvalidated one.
        if (!tryLock('settings', 'validating')) {
          return json(409, { error: 'busy', current: busyLocks.get('settings') });
        }
        try {
          const failure = await probeProxy(candidateProxy);
          if (failure) return json(400, { error: 'proxy validation failed — ' + failure });
          next.proxy = candidateProxy;
        } finally {
          unlock('settings');
        }
      }
      await writeFileAtomic(SETTINGS_FILE, JSON.stringify(next, null, 2) + '\n');
      return json(200, { saved: true, ...next });
    }
  }

  // BACKLOG 11, reworked 2026-11-08: the native Windows folder dialog is
  // gone. Every spawn context this hub can produce -- a detached console
  // child, a hidden-window child, even a Task Scheduler /IT interactive task
  // -- rendered the picker invisibly (measured against both monitors:
  // PowerShell sat inside BrowseForFolder for minutes with no window on
  // screen, WinForms and Shell COM alike), so the picker moved into the
  // page: the server LISTS directories (a browser page has no filesystem
  // reach; the server has it from any context) and the user navigates in an
  // in-page modal. Read-only, no busy locks, `dirs` are FULL paths so the
  // client never does path math.
  if (pathname === '/api/settings/list-dirs' && req.method === 'GET') {
    const asked = new URL(req.url, 'http://localhost').searchParams.get('p');
    if (!asked) {
      // No path: the drive roots are the top of the picker (Windows).
      const roots = [];
      for (let c = 65; c <= 90; c++) {
        const drive = String.fromCharCode(c) + ':\\';
        try { await stat(drive); roots.push(drive); } catch {}
      }
      return json(200, { path: null, parent: null, roots });
    }
    const target = path.resolve(asked.trim());
    if (!path.isAbsolute(target)) return json(400, { error: 'path must be absolute' });
    try {
      const entries = await readdir(target, { withFileTypes: true });
      const dirs = entries.filter((d) => d.isDirectory()).map((d) => path.join(target, d.name))
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      const parent = target === path.dirname(target) ? null : path.dirname(target);
      return json(200, { path: target, parent, dirs: dirs.slice(0, 400), truncated: dirs.length > 400 });
    } catch (err) {
      return json(400, { error: `cannot list ${target}: ${err.message.split('\n')[0]}` });
    }
  }

  // BACKLOG 11: switch the archive root to `path`, moving the current tree.
  // The move is a job (key 'move-out') under a GLOBAL lock -- nothing else
  // may run while the archive walks away. Copy-with-size-verify first
  // (resumable: existing equal-size files skip), settings commit only after
  // full verification, source kept (deleted manually once happy), then a
  // ctl restart so every path constant re-resolves.
  if (pathname === '/api/settings/output-dir' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(400, { error: 'expected { path }' }); }
    const target = typeof body?.path === 'string' && body.path.trim() ? path.resolve(body.path.trim()) : null;
    if (!target || !path.isAbsolute(target)) return json(400, { error: 'path must be an absolute directory path' });
    if (target === ROOT) return json(400, { error: 'that is the current archive root' });
    if (target.startsWith(ROOT + path.sep) || ROOT.startsWith(target + path.sep)) {
      return json(400, { error: 'the new root must not overlap the current one' });
    }
    if (busyLocks.size > 0) return json(409, { error: 'busy', current: [...busyLocks.values()].join(', ') });
    if (moveCleanupRunning) return json(409, { error: 'busy', current: 'deleting the previous archive copy' });
    if (!tryLock('move-out', 'moving')) return json(409, { error: 'busy', current: 'moving' });
    ensureStatus('move-out', 'settings', null);
    cancelled.delete('move-out');
    setMapStatus('move-out', { status: 'building', stage: 'moving archive', progress: 0 });
    addLog('move-out', `archive move queued: ${ROOT} -> ${target}`);
    runMoveOut(target);
    return json(202, { started: true, key: 'move-out' });
  }

  if (pathname === '/api/settings/output-dir/cancel' && req.method === 'POST') {
    if (busyLocks.get('move-out') !== 'moving') return json(409, { error: 'no archive move running' });
    cancelKey('move-out');
    addLog('move-out', 'cancel requested for the archive move');
    return json(202, { cancelled: true, key: 'move-out' });
  }

  // Cancel for the online catalog update (BACKLOG 2 review finding): while it
  // holds the shared 'catalog' lock there was no way to stop it at all.
  if (pathname === '/api/catalog/update/cancel' && req.method === 'POST') {
    if (busyLocks.get('catalog') !== 'update') {
      return json(409, { error: 'no catalog update running' });
    }
    cancelKey('catalog-update');
    addLog('catalog-update', 'cancel requested for the catalog update');
    return json(202, { cancelled: true });
  }

  if (pathname === '/api/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify([...mapStatuses.values()]));
    return true;
  }

  // Verify records (BACKLOG 2c): the whole out/.state/verify/ directory, keyed
  // by map key ('__' in the filename back to '/'). A missing directory (no
  // verify has ever run) is an empty result, never an error; an unreadable
  // file is skipped rather than failing the whole response.
  if (pathname === '/api/verify' && req.method === 'GET') {
    const records = {};
    try {
      for (const f of await readdir(VERIFY_DIR)) {
        if (!f.endsWith('.json')) continue;
        try {
          records[f.slice(0, -'.json'.length).replaceAll('__', '/')] =
            JSON.parse(await readFile(path.join(VERIFY_DIR, f), 'utf8'));
        } catch {}
      }
    } catch {}
    return json(200, { records });
  }

  // Storage breakdown (BACKLOG 8): exact on-disk bytes per ready map, split
  // into tiles/media/data. Local disk only — the drawer fetches this once per
  // page load (alongside the catalog) and renders from the snapshot; nothing
  // polls it.
  if (pathname === '/api/storage' && req.method === 'GET') {
    const ready = [];
    try {
      const catalog = JSON.parse(await readFile(path.join(ROOT, 'viewer/catalog.json'), 'utf8'));
      for (const g of catalog.games) {
        for (const m of g.maps) {
          if (m.status === 'ready') ready.push({ key: `${g.id}/${m.slug}`, game: g.id, slug: m.slug });
        }
      }
    } catch {}
    return json(200, await storageCache.get(ready, ROOT));
  }

  if (pathname.startsWith('/api/logs/') && req.method === 'GET') {
    const key = decodeURIComponent(pathname.slice('/api/logs/'.length));
    if (!key) { res.writeHead(400).end('missing key'); return true; }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const s = mapStatuses.get(key);
    if (s) for (const line of s.logs) res.write('data: ' + JSON.stringify({ line }) + '\n\n');
    if (!sseClients.has(key)) sseClients.set(key, new Set());
    sseClients.get(key).add(res);
    req.on('close', () => {
      sseClients.get(key)?.delete(res);
      if (sseClients.get(key)?.size === 0) sseClients.delete(key);
    });
    return true;
  }

  // Per-game operations (BACKLOG 2c): download-all (the not-ready maps) and
  // verify (the ready maps, sequentially, each writing its verify record).
  // Both run as one job under the 'game:<id>' lock, cancellable through the
  // same cancelKey machinery; the job releases per-map locks as it goes.
  const gameAll = /^\/api\/games\/([^/]+)\/(download-all|verify|cancel)$/.exec(pathname);
  void 0;
  if (gameAll && req.method === 'POST') {
    const game = decodeURIComponent(gameAll[1]);
    const action = gameAll[2];
    const jobKey = `game:${game}`;

    if (action === 'cancel') {
      if (!busyLocks.has(jobKey)) return json(409, { error: `no operation running for ${game}` });
      cancelKey(jobKey);
      // Cancel ONLY the maps this game job queued: a single-map download or
      // verify started independently of the job is not the job's to kill
      // (BACKLOG 2 review finding) -- gameJobKeys records the job's own set.
      for (const k of (gameJobKeys.get(jobKey) ?? [])) if (busyLocks.has(k)) cancelKey(k);
      addLog(jobKey, `cancel requested for ${game}`);
      return json(202, { cancelled: true, game });
    }

    let catalog;
    try { catalog = await readCatalog(); } catch { return json(404, { error: 'catalog not built' }); }
    const g = catalog.games.find((x) => x.id === game);
    if (!g) return json(400, { error: `unknown game '${game}'` });

    // Same opt-in as the single-map add: { media: true } in the body, absent
    // meaning lean (BACKLOG 9).
    let allBody = {};
    try { allBody = JSON.parse(await readBody(req) || '{}'); } catch { allBody = {}; }
    const allWantsMedia = allBody.media === true;

    // One in-flight operation per game job AND per map of that game.
    const held = gameLock(game);
    if (held) return json(409, { error: 'busy', current: held.label });

    if (action === 'verify') {
      const ready = g.maps.filter((m) => m.status === 'ready').map((m) => m.slug);
      if (!ready.length) return json(200, { started: false, game, maps: [], reason: 'no ready maps to verify' });
      ensureStatus(jobKey, game, null);
      cancelled.delete(jobKey);
      tryLock(jobKey, 'verify-all');
      setMapStatus(jobKey, { status: 'verifying', stage: 'starting', progress: 0 });
      addLog(jobKey, `verify-all queued for ${game}: ${ready.length} maps`);
      gameJobKeys.set(jobKey, ready.map((slug) => `${game}/${slug}`));
      verifyGame(game, ready, jobKey);
      return json(202, { started: true, game, maps: ready, key: jobKey });
    }

    const pending = g.maps.filter((m) => m.status !== 'ready').map((m) => m.slug);
    if (!pending.length) return json(200, { started: false, game, maps: [], reason: 'all maps are ready' });

    ensureStatus(jobKey, game, null);
    cancelled.delete(jobKey);
    tryLock(jobKey, 'download-all');
    setMapStatus(jobKey, { status: 'downloading', stage: 'starting', progress: 0 });
    addLog(jobKey, `download-all queued for ${game}: ${pending.length} maps`);
    gameJobKeys.set(jobKey, pending.map((slug) => `${game}/${slug}`));
    addAll(game, pending, jobKey, { media: allWantsMedia });

    return json(202, { started: true, game, maps: pending, key: jobKey });
  }

  if (pathname.startsWith('/api/maps/') && req.method === 'POST') {
    const parts = pathname.split('/').filter(Boolean); // api, maps, game, slug, action
    const game = parts[2];
    const slug = parts[3];
    const action = parts[4];
    const key = `${game}/${slug}`;

    if (!game || !slug || !['add', 'remove', 'readd', 'verify', 'cancel', 'media', 'removemedia'].includes(action)) {
      return json(400, { error: 'expected /api/maps/:game/:slug/(add|remove|readd|verify|cancel|media|removemedia)' });
    }

    if (action === 'cancel') {
      if (!busyLocks.has(key)) return json(409, { error: `no operation running for ${key}` });
      cancelKey(key);
      addLog(key, `cancel requested for ${key}`);
      return json(202, { cancelled: true, key });
    }

    let catalog;
    try { catalog = await readCatalog(); } catch { return json(404, { error: 'catalog not built' }); }
    const catalogMap = catalog.games.find((g) => g.id === game)?.maps.find((m) => m.slug === slug);
    if (!catalogMap) {
      return json(400, { error: `unknown map '${key}'` });
    }

    // Pin images are opt-in (BACKLOG 9): the body's media flag defaults to
    // FALSE -- an add without an explicit { media: true } skips the media
    // steps. The hub's checkbox sends it; curl callers get the lean add.
    let body = {};
    try { body = JSON.parse(await readBody(req) || '{}'); } catch { body = {}; }
    const wantsMedia = body.media === true;

    // Verify is read-only reporting over a complete mirror; the media actions
    // need a map whose tiles/data exist (they only add or remove the images).
    if ((action === 'verify' || action === 'media' || action === 'removemedia') && catalogMap.status !== 'ready') {
      unlock(key);
      return json(400, { error: `${action} needs a ready map: '${key}' is '${catalogMap.status}'` });
    }

    // Busy lock first, so a second action on a busy key always answers
    // 409 { error: 'busy', current } (BACKLOG 2c) -- including remove and
    // redownload against a running verify or download.
    if (!tryLock(key, action)) {
      return json(409, { error: 'busy', current: busyLocks.get(key) });
    }

    // Verify is read-only reporting over a complete mirror, so it is offered
    // for ready maps only -- the same set the grid's Verify buttons render.
    if (action === 'verify' && catalogMap.status !== 'ready') {
      unlock(key);
      return json(400, { error: `verify needs a ready map: '${key}' is '${catalogMap.status}'` });
    }

    ensureStatus(key, game, slug);
    cancelled.delete(key);
    addLog(key, `queued ${action} for ${key}`);
    runMapOp(key, game, slug, action, { media: wantsMedia });

    return json(202, { started: true, key, action });
  }

  return false;
}

// Crash diagnosability (2026-11-17): the hub died once with zero trace in
// server.log, and a silent death is undiagnosable by design. Route the two
// async-crash paths through the durable errors log, then exit with the
// default crash semantics -- ctl start brings the hub back, and the next
// occurrence names itself. Node's default for both events is already fatal,
// so availability is unchanged; only the silence is removed.
process.on('uncaughtException', (e) => {
  console.error('[serve] uncaughtException:', e?.stack ?? e);
  logError('hub', e instanceof Error ? e : new Error(String(e)), { stage: 'uncaughtException' })
    .catch(() => {})
    .finally(() => process.exit(1));
});
process.on('unhandledRejection', (e) => {
  console.error('[serve] unhandledRejection:', e);
  logError('hub', e instanceof Error ? e : new Error(String(e)), { stage: 'unhandledRejection' })
    .catch(() => {})
    .finally(() => process.exit(1));
});

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    if (await handleApi(req, res, pathname)) return;

    let rel;
    try { rel = decodeURIComponent(pathname); } catch { rel = pathname; }
    if (rel === '/') {
      // Redirect, not a content rewrite: the pages' relative links
      // (settings.html, hub.html) resolve against the BROWSER URL, and at
      // '/' they resolved to /settings.html — a 404. With /viewer/ in the
      // URL every relative link works, file:// included.
      res.writeHead(302, { Location: '/viewer/hub.html' });
      return res.end();
    }

    const file = path.resolve(ROOT, '.' + rel);
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden');
      return;
    }

    // Tracked-page preference: only for the hand-written pages at the
    // archive's viewer root (never maps/<...>/overlay.js etc.). Consulted
    // BEFORE the archive stat -- a page the archive doesn't carry yet (a new
    // one before its first ctl deploy) must still be served from the repo.
    // In the fresh-clone layout ROOT is the repo's out/, so tracked === the
    // archive path and the preference is a no-op there.
    let target = file;
    const relName = rel === '/viewer' || rel === '/viewer/' ? 'index.html' : path.basename(rel);
    const inViewerRoot = rel === '/viewer' || rel === '/viewer/' || rel.startsWith('/viewer/');
    if (TRACKED_PAGES.has(relName) && inViewerRoot) {
      try {
        const tracked = path.join(REPO_VIEWER, relName);
        if (tracked !== target && (await stat(tracked)).isFile()) target = tracked;
      } catch { /* no tracked copy: serve the archive's */ }
    }
    const info = await stat(target);
    if (info.isDirectory()) target = path.join(target, 'index.html');
    const buf = await readFile(target);
    const type = TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream';
    // Strong ETag over the exact bytes we serve: no-cache + revalidation turns
    // every revisit of a 2.3 MB overlay payload into a 304 (no body), while
    // still guaranteeing freshness the moment a payload regenerates.
    const etag = `"${createHash('md5').update(buf).digest('hex')}"`;
    const immutableish = rel.startsWith('/tiles/') || rel.startsWith('/media/');
    const cacheControl = immutableish ? 'public, max-age=3600' : 'no-cache';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
      return res.end();
    }
    const headers = { 'Content-Type': type, 'Cache-Control': cacheControl, ETag: etag };
    let body = buf;
    if (TEXT_TYPES.has(path.extname(target).toLowerCase()) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      body = gzipSync(buf);
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
    }
    res.writeHead(200, headers);
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  }
});

// Bind with retry: a restart's stop->start races the old process releasing
// :8899 (measured 2026-11-07 -- the archive-move restart crashed the fresh
// server with EADDRINUSE and left the hub down). Windows releases the port
// within seconds of the kill; retrying makes every restart self-heal,
// whichever wrapper (ctl, the move job, a bare run.sh) performed it.
let bindAttempts = 0;
const bind = () => {
  bindAttempts++;
  server.listen(PORT, '127.0.0.1', () => {
    console.log('serving ' + ROOT + ' on http://localhost:' + PORT + '/');
    // Boot-time completion of a previous archive move (see
    // resumeMoveCleanup): report done + delete the recorded source tree.
    resumeMoveCleanup().catch((e) => console.error('move cleanup failed: ' + e.message));
  });
};
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE' && bindAttempts < 10) {
    console.log('port ' + PORT + ' busy -- retrying the bind (' + bindAttempts + '/10) in 1.5s');
    setTimeout(bind, 1500);
  } else {
    console.error('server error:', err && err.message);
    process.exit(1);
  }
});
bind();
