#!/usr/bin/env node
// Download EVERY available map into the archive, one map at a time, over days.
// This is the VPS companion to measure-all.mjs: the sweep measures the site,
// this fills the archive. Two modes:
//
//   node src/pipeline/download-all.mjs --dry-run   # targets + totals, no work
//   node src/pipeline/download-all.mjs             # lean: tiles + data only
//   node src/pipeline/download-all.mjs --media     # + pin images, WebP-optimized
//
// Flags: --media --dry-run --force --retry-failed --limit N --only KEY-SUBSTR
//        --cooldown-ms N
//
// --retry-failed clears the failed list (transient failures, crashes);
// measure REFUSALS land in the skipped list instead and stay there — they are
// deterministic (world-edge rect, parent-shared holes, drift) and need a
// human, so a re-run does not grind through them; --force overrides both.
// A lean run upgrades to --media later: done-state is per mode.
//
// VPS-only by policy (RESUME.md): sustained proxied node load gets killed on
// the dev box, and a days-long run is exactly the traffic pattern a CDN's WAF
// profiles. The script refuses to start with a proxy anywhere in sight
// (settings.json proxy or shell env) — the hub is the tool for interactive
// downloads on the dev machine.
//
// Pacing doctrine (do not hammer the site, never earn an IP restriction):
// - ONE map at a time, in sizeBytes order (small first: cheap wins surface
//   systematic failures early). Tile concurrency inside mirror.mjs stays the
//   config value the hub has used for months — the lever here is the
//   inter-map cooldown, not deeper parallelism.
// - --cooldown-ms (default 15 s) sleeps after EVERY map, success or failure.
// - Consecutive failures trip a circuit breaker: 5 in a row pauses 15 minutes;
//   12 in a row aborts with the state saved. A measure REFUSAL resets the
//   counter — it just completed hundreds of successful CDN requests, so the
//   network is demonstrably fine; refusals are our code's decision, not the
//   site being hostile.
// - A WAF 701 pauses 30 minutes immediately; the third 701 aborts. The IP is
//   being profiled — back off, don't negotiate.
//
// Failure handling: every step is a child process (the same scripts the hub
// spawns), so a crash kills one map, not the run. lib/http's fetch policy
// (timeouts, bounded retries, 403-is-absent) governs the children; the state
// file (out/.state/download-all-state.json, atomic after every map) makes the
// run itself resumable across reboots and re-runs. SIGINT/SIGTERM kills the
// current child, saves state, exits — a re-run continues where this stopped.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { readSettings, spawnEnv } from '../lib/settings.mjs';
import { outPath } from '../lib/paths.mjs';
import { MAPS } from '../lib/maps.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GENERATED = path.join(REPO, 'src', 'lib', 'maps.generated.json');
const STATE_PATH = outPath('.state', 'download-all-state.json');
const LOCK_PATH = outPath('.state', 'download-all.lock');
const CATALOG_PATH = outPath('viewer', 'catalog.json');
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

// ---- pure planning (exported for test/download-all.test.mjs) ----------------

/** Flatten + filter + order the run's targets. Small first, then key — cheap
 *  wins prove the pipeline, and unknown sizes go last. Skips (unless force):
 *  done in THIS mode, already ready, previously refused (--skipped), and
 *  --only mismatches. */
export function planTargets(catalogMaps, { state = {}, mode = 'lean', force = false, only = null, limit = null } = {}) {
  const skipped = [];
  const targets = [];
  for (const m of catalogMaps) {
    const key = m.key;
    if (only && !key.includes(only)) continue;
    if (!force && state.done?.[key]?.mode === mode) { skipped.push({ key, reason: `already done (${mode} run)` }); continue; }
    if (!force && state.skipped?.[key]) { skipped.push({ key, reason: 'refused previously — needs a human' }); continue; }
    if (!force && m.status === 'ready') { skipped.push({ key, reason: 'already ready' }); continue; }
    targets.push(m);
  }
  targets.sort((a, b) => (a.sizeBytes ?? Infinity) - (b.sizeBytes ?? Infinity) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const limited = limit != null ? targets.slice(0, limit) : targets;
  return { targets: limited, skipped, deferred: limit != null ? targets.slice(limited.length).map((m) => m.key) : [] };
}

/** The ordered child steps for one map. measure only when unregistered; pin
 *  images only in media mode. `registered` is computed by the caller per map
 *  (the registry changes as the run measures new maps). */
export function childPlan(key, { media = false, registered = false } = {}) {
  const steps = [];
  if (!registered) steps.push({ label: 'measure', script: 'src/pipeline/measure.mjs', keyArg: false });
  steps.push({ label: 'mirror', script: 'src/pipeline/mirror.mjs', keyArg: true });
  steps.push({ label: 'fetch-data', script: 'src/pipeline/fetch-data.mjs', keyArg: true });
  if (media) {
    steps.push({ label: 'fetch-pin-images', script: 'src/pipeline/fetch-pin-images.mjs', keyArg: true });
    steps.push({ label: 'optimize-images', script: 'src/pipeline/optimize-images.mjs', keyArg: true });
  }
  steps.push({ label: 'build-viewer-data', script: 'src/pipeline/build-viewer-data.mjs', keyArg: true });
  return steps;
}

/** The circuit breaker. Pure: decisions from counters only. A measure refusal
 *  resets consecutiveFails (its own caller decides; see the run loop). */
export function nextBackoff({ consecutiveFails = 0, seventies = 0, pauseFails = 5, abortFails = 12, cooldownMs = 15_000 } = {}) {
  if (seventies >= 3) return { action: 'abort', ms: 0, reason: `${seventies} WAF 701 refusals — the IP is being profiled; a longer run only confirms it` };
  if (consecutiveFails >= abortFails) return { action: 'abort', ms: 0, reason: `${consecutiveFails} consecutive map failures` };
  if (seventies > 0) return { action: 'pause', ms: 30 * 60_000, reason: 'WAF 701 — backing off 30 minutes' };
  if (consecutiveFails >= pauseFails) return { action: 'pause', ms: 15 * 60_000, reason: `${consecutiveFails} consecutive failures — backing off 15 minutes` };
  return { action: 'continue', ms: cooldownMs, reason: null };
}

// ---- impure orchestration ----------------------------------------------------

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

const flagValue = (name) => {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
};

function readState() {
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return { done: s.done ?? {}, failed: s.failed ?? {}, skipped: s.skipped ?? {} };
  } catch {
    return { done: {}, failed: {}, skipped: {} };
  }
}

const saveState = async (state) => {
  state.updatedAt = new Date().toISOString();
  state.startedAt ??= state.updatedAt;
  await writeFileAtomic(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
};

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function pidIsNodeImage(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('node'); // Linux VPS
  } catch { return true; } // Windows dev box: pid alive, assume it's node
}

/**
 * The lock decision, pure (test/download-all.test.mjs): content is the lock
 * file's text (null = no file). A live node pid refuses; a dead one, a live
 * non-node one (the pid was recycled -- the original run is gone) and
 * garbage content all stale-break. The recycled-pid suspicion mirrors
 * ctl.mjs's stop() guard.
 */
export function lockVerdict(content, { alive = false, isNodeImage = false } = {}) {
  const pid = Number(typeof content === 'string' ? content.trim() : '');
  if (!pid) return { ok: true, stale: true, holder: null };
  if (alive && isNodeImage) return { ok: false, holder: pid };
  return { ok: true, stale: true, holder: pid };
}

async function acquireLock() {
  if (existsSync(LOCK_PATH)) {
    const content = readFileSync(LOCK_PATH, 'utf8');
    const pid = Number(content.trim());
    const v = lockVerdict(content, { alive: pidAlive(pid), isNodeImage: pidIsNodeImage(pid) });
    if (!v.ok) return v;
    console.log(`[download-all] stale lock from pid ${v.holder ?? '?'} (not running) — breaking it`);
  }
  await writeFileAtomic(LOCK_PATH, String(process.pid));
  return { ok: true };
}

/** The registry the run trusts: MAPS (static + generated-at-import) plus the
 *  generated file re-read per map — children register new maps mid-run. */
function isRegistered(key) {
  if (MAPS[key]) return true;
  try { return Boolean(JSON.parse(readFileSync(GENERATED, 'utf8'))[key]); } catch { return false; }
}

function spawnStep(script, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    const grab = (d) => { out += d; if (out.length > 32_000) out = out.slice(-24_000); };
    child.stdout.on('data', grab);
    child.stderr.on('data', grab);
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function main() {
  const MEDIA = process.argv.includes('--media');
  const DRY = process.argv.includes('--dry-run');
  const FORCE = process.argv.includes('--force');
  const RETRY_FAILED = process.argv.includes('--retry-failed');
  const ONLY = flagValue('only');
  const LIMIT = flagValue('limit') != null ? Number(flagValue('limit')) : null;
  const COOLDOWN = Number(flagValue('cooldown-ms') ?? 15_000);
  const mode = MEDIA ? 'media' : 'lean';
  const releaseLock = () => { try { unlinkSync(LOCK_PATH); } catch { /* already gone */ } };

  console.log(`[download-all] mode=${mode} pid=${process.pid}`);

  // VPS guard FIRST — before any network or heavy work.
  const settings = readSettings(REPO);
  const proxyEnv = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].filter((k) => process.env[k]);
  if (settings.proxy || proxyEnv.length || process.env.NODE_USE_ENV_PROXY) {
    console.error(`[download-all] REFUSED: a proxy is configured (settings.proxy=${settings.proxy}, env: ${proxyEnv.join(',') || 'NODE_USE_ENV_PROXY'}).`);
    console.error('Sustained proxied load is killed on the dev box and profiles the proxy exit — this run belongs on a proxy-less VPS (RESUME.md).');
    process.exit(1);
  }

  const lock = await acquireLock();
  if (!lock.ok) {
    console.error(`[download-all] REFUSED: another run holds the lock (pid ${lock.holder}).`);
    process.exit(1);
  }

  const fail = async (message) => {
    console.error(message);
    releaseLock();
    process.exit(1);
  };

  // Media mode needs sharp (the one sanctioned dependency, pinned in
  // package.json). Fail here, with the install hint, not at map 200.
  if (MEDIA) {
    try { await import('sharp'); } catch {
      return fail('[download-all] REFUSED: --media needs sharp and it is not installed.\nOn the VPS: `npm install` (bare — installs the pinned version; `npm install sharp` would float the pin).');
    }
  }

  // Fresh catalog: one online build, then fall back to the existing file.
  console.log('[download-all] refreshing the catalog (build-catalog, online)…');
  const catalogRun = await spawnStep('src/pipeline/build-catalog.mjs', [], spawnEnv(process.env, settings));
  if (catalogRun.code !== 0) console.log(`[download-all] build-catalog exited ${catalogRun.code} — using the existing catalog.json as-is`);
  let catalogMaps;
  try {
    const catalog = JSON.parse(readFileSync(CATALOG_PATH, 'utf8'));
    catalogMaps = catalog.games.flatMap((g) => g.maps.map((m) => ({ key: `${g.id}/${m.slug}`, status: m.status, sizeBytes: m.sizeBytes })));
  } catch (e) {
    return fail(`[download-all] REFUSED: no usable catalog (${e.message}) — run build-catalog.mjs once.`);
  }

  const state = readState();
  if (RETRY_FAILED) {
    state.failed = {};
    await saveState(state);
    console.log('[download-all] --retry-failed: cleared the failed list');
  }

  const { targets, skipped, deferred } = planTargets(catalogMaps, { state, mode, force: FORCE, only: ONLY, limit: LIMIT });
  const totalBytes = targets.reduce((a, m) => a + (m.sizeBytes ?? 0), 0);
  console.log(`[download-all] targets: ${targets.length} (${(totalBytes / 1e9).toFixed(1)} GB known tiles), skipped by filters: ${skipped.length}, deferred by --limit: ${deferred.length}`);
  for (const s of skipped.slice(0, 12)) console.log(`  skip: ${s.key} — ${s.reason}`);
  if (skipped.length > 12) console.log(`  … and ${skipped.length - 12} more`);

  if (DRY) {
    for (const t of targets) console.log(`  target: ${t.key} (${t.sizeBytes ? (t.sizeBytes / 1e6).toFixed(1) + ' MB' : 'size unknown'}, ${t.status})`);
    console.log('[download-all] dry run — no work done. Wall-clock at the hub\'s measured tile rates plus cooldowns: days, not hours.');
    releaseLock();
    return;
  }

  const fsFree = async () => { const s = await statfs(outPath()); return s.bavail * s.bsize; };
  const aborter = new AbortController();
  let currentChild = null;
  const stop = async (signal) => {
    console.log(`\n[download-all] ${signal} — killing the current child, saving state, exiting.`);
    aborter.abort();
    currentChild?.kill('SIGTERM');
    await saveState(state);
    releaseLock();
    process.exit(130);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));

  let consecutiveFails = 0;
  let seventies = 0;
  let done = 0;
  const t0 = Date.now();

  for (const target of targets) {
    const key = target.key;
    const [game, slug] = key.split('/');
    try {
      const free = await fsFree();
      if (free < 5e9) {
        console.error(`[download-all] ABORT: ${(free / 1e9).toFixed(1)} GB free on the archive volume — under the 5 GB floor. Fix disk, then re-run (state is saved).`);
        await saveState(state); releaseLock(); process.exit(1);
      }

      const registered = isRegistered(key);
      const steps = childPlan(key, { media: MEDIA, registered });
      console.log(`\n[download-all] === ${key} (${done + 1}/${targets.length}${registered ? '' : ', unregistered — will measure'}) ===`);
      const mapT0 = Date.now();
      let failure = null;
      let refused = null;
      for (const step of steps) {
        const args = step.keyArg ? [key] : [`https://mapgenie.io/${game}/maps/${slug}`, '--json', outPath(`.measure-${game}-${slug}.json`)];
        console.log(`[download-all] $ node ${step.script} ${args.join(' ')}`);
        currentChild = spawn(process.execPath, [step.script, ...args], { cwd: REPO, env: spawnEnv(process.env, settings), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        // Stream child output so the VPS journal shows progress, capping memory.
        let tail = '';
        currentChild.stdout.on('data', (d) => { process.stdout.write(d); tail += d; if (tail.length > 24_000) tail = tail.slice(-16_000); });
        currentChild.stderr.on('data', (d) => { process.stderr.write(d); tail += d; if (tail.length > 24_000) tail = tail.slice(-16_000); });
        const code = await new Promise((res) => currentChild.on('close', res));
        currentChild = null;
        // WAF detection BEFORE the exit-code check: a 701 fails the step, and
        // `HTTP 701` cannot collide with tile coordinates (measure's hint line).
        if (/HTTP 701|WAF refused/.test(tail)) seventies++;
        if (code !== 0) {
          const refusedLine = tail.split('\n').find((l) => l.includes('REFUSED:'));
          if (step.label === 'measure' && refusedLine) refused = refusedLine.trim().slice(0, 300);
          else failure = { step: step.label, code, error: tail.split('\n').filter(Boolean).pop()?.slice(0, 300) ?? `exit ${code}` };
          break;
        }
        if (step.label === 'measure') {
          // The hub's exact registration pattern: validate identity, then
          // merge atomically — the registry is what mirror's spawn trusts.
          try {
            const tmp = outPath(`.measure-${game}-${slug}.json`);
            const entry = JSON.parse(readFileSync(tmp, 'utf8'));
            if (entry.game !== game || entry.slug !== slug) throw new Error(`measure resolved to ${entry.game}/${entry.slug}, not ${key}`);
            const gen = existsSync(GENERATED) ? JSON.parse(readFileSync(GENERATED, 'utf8')) : {};
            gen[key] = entry;
            await writeFileAtomic(GENERATED, JSON.stringify(gen, null, 2));
            console.log(`[download-all] registered ${key} (map ${entry.id}, z${entry.zoomMin}..${entry.zoomMax})`);
          } catch (e) {
            failure = { step: 'register', code: 0, error: e.message };
            break;
          }
        }
      }

      if (refused) {
        // Deterministic, needs a human; NOT a network failure — the sweep
        // behind it just made hundreds of successful requests.
        consecutiveFails = 0;
        state.skipped[key] = { at: new Date().toISOString(), reason: refused };
        console.log(`[download-all] SKIPPED ${key} — ${refused}`);
      } else if (failure) {
        consecutiveFails++;
        state.failed[key] = { at: new Date().toISOString(), step: failure.step, code: failure.code, error: failure.error };
        console.log(`[download-all] FAILED ${key} at ${failure.step} — ${failure.error}`);
      } else {
        consecutiveFails = 0;
        done++;
        delete state.failed[key];
        state.done[key] = { at: new Date().toISOString(), ms: Date.now() - mapT0, mode };
        console.log(`[download-all] DONE ${key} in ${(state.done[key].ms / 1000).toFixed(0)}s`);
      }
      await saveState(state);
    } catch (e) {
      consecutiveFails++;
      state.failed[key] = { at: new Date().toISOString(), step: 'orchestrator', code: -1, error: String(e).slice(0, 300) };
      await saveState(state);
      console.log(`[download-all] FAILED ${key} at orchestrator level — ${e}`);
    }

    const backoff = nextBackoff({ consecutiveFails, seventies, cooldownMs: COOLDOWN });
    if (backoff.action === 'abort') {
      console.error(`[download-all] ABORT: ${backoff.reason}`);
      console.error(`[download-all] state saved to ${STATE_PATH} — fix the cause, re-run with --retry-failed.`);
      break;
    }
    if (backoff.action === 'pause') console.log(`[download-all] PAUSING ${Math.round(backoff.ms / 60000)} min — ${backoff.reason}`);
    await sleep(backoff.ms, aborter.signal);
  }

  await saveState(state);
  releaseLock();
  const mins = ((Date.now() - t0) / 60000).toFixed(0);
  console.log(`\n[download-all] finished in ${mins} min: ${done} done, ${Object.keys(state.failed).length} failed, ${Object.keys(state.skipped).length} skipped (cumulative).`);
  const failedKeys = Object.keys(state.failed);
  if (failedKeys.length) {
    console.log('[download-all] failed keys (retryable — mirror resumes partial maps):');
    for (const k of failedKeys) console.log(`  ${k} — ${state.failed[k].step}: ${state.failed[k].error}`);
    console.log('[download-all] re-run the same command with --retry-failed to retry them.');
  }
  const skippedKeys = Object.keys(state.skipped);
  if (skippedKeys.length) {
    console.log('[download-all] skipped keys (measure refusals — need a human):');
    for (const k of skippedKeys) console.log(`  ${k} — ${state.skipped[k].reason}`);
  }
}

// build-catalog's main-guard: importing this file (the tests) runs nothing.
if (isMain) {
  await main().catch(async (e) => {
    // A fatal outside the per-map try/catch must still release the lock —
    // a leaked lock would refuse every future run (seen once in the smoke).
    console.error(`[download-all] fatal: ${e?.stack ?? e}`);
    try { unlinkSync(LOCK_PATH); } catch { /* already gone */ }
    process.exit(1);
  });
}
