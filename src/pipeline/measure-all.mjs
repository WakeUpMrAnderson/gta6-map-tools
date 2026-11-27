#!/usr/bin/env node
// The one-time sweep that sizes every unmirrored sitemap map (BACKLOG section
// 4, the remainder). The machinery was already shipped -- census-size.mjs,
// lib/size.mjs, lib/rect.mjs, lib/http.mjs -- what this adds is the part that
// only a sweep needs: a rect for a never-measured map, discovered without
// downloading it, and ~775 of them orchestrated resumably.
//
//   node measure-all.mjs [--only <game>/<slug>] [--limit N] [--workers 4]
//                        [--force] [--max-minutes-per-map 20]
//
// WHY HEAD-FIRST (measured 2026-10-24, BACKLOG 4): the sweep is ~775 maps,
// ~13 GB of traffic and ~1.5 days at 4-way on a VPS at ~19k requests/map --
// versus ~14k body GETs (~45 MB) per map if each rect were trimmed the
// measure.mjs way (md5 every zoomMax tile). Per map, the pipeline is:
//
//   1. id + seed: the maps API list (6h cache) gives the id; the detail
//      endpoint /api/v1/maps/<id> gives initial_latitude/initial_longitude --
//      verified byte-equal to the page's mapConfig.start_lng/start_lat, i.e.
//      the same seed measure.mjs ring-expands from.
//   2. tile sets: the page's window.mapData is PRIMARY (tile_sets[].pattern
//      is authoritative for names, axis order and zoom ranges). On WAF
//      701/403/failure, candidateSetNames() probed at the seed (both axis
//      orders; the order that reaches the highest zoom wins) and the entry is
//      marked setsProbed: true.
//   3. discoverRect (lib/sweep.mjs): HEAD-only ring walk to the 403 boundary,
//      then the trim body-GETs ONE low zoom (<= 4096 tiles) and shifts the
//      modal-md5 content bbox up -- a safe outer bound, never a cut.
//   4. censusTiles + censusMedia under the exact census-size.mjs rules
//      (exact-or-nothing; media failure => mediaBytes: null, complete: false,
//      never a guess), then the merged index write.
//
// Refusals (no seed, no content, world edge, >1% errors, trim/ring/budget
// limits) NEVER enter the size index -- they must retry next run -- and are
// appended to out/viewer/sweep-log.json as { key, reason, at }. Completed
// index entries are skipped (unless --force) and registry maps are always
// skipped (census-size.mjs owns them). That is the whole resumability story:
// re-running is a no-op once every map is measured or named in the log.
//
// VPS-clean by construction: no proxy address, no absolute paths, no machine
// facts in this file. When the environment carries HTTP_PROXY/HTTPS_PROXY (+
// NODE_USE_ENV_PROXY=1), Node's fetch routes through it; unset, every request
// goes direct. The per-map wall budget bounds a wedged map (a refusal, not a
// hang), and every worker's network call has an explicit timeout.
import { loadIndex, saveIndex } from '../lib/size.mjs';
import { MAPS } from '../lib/maps.mjs';
import { mapsApiList, sitemapMaps } from './build-catalog.mjs';
import {
  SWEEP_LOG_PATH, SweepRefusal, appendSweepLog, censusMedia, censusTiles,
  discoverRect, findMapsEntry, loadSweepLog, mapDetail, pageTileSets,
  probeTileSets, refusalsInForce, seedOfDetail, shouldSkip, sweepEntry,
} from '../lib/sweep.mjs';

// Each map worker's request concurrency. 4 workers x 8 = 32 in flight --
// polite, measured-safe territory (the census policy was measured at ~34
// HEAD/s with concurrency 16 and zero errors, 2026-10-23).
const WORKER_CONCURRENCY = 8;

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};

// Strict argv validation: this is the launcher of a 1.5-day unattended sweep,
// so a typo'd or stray argument must fail loudly -- a silently ignored
// '--wokers 8' would run to completion with wrong settings (observed live:
// '--workers abc' was silently dropped by a name bug and a full sweep ran).
const USAGE = 'usage: node measure-all.mjs [--only <game>/<slug>] [--limit N] [--workers 4] [--force] [--max-minutes-per-map 20]';
const VALUE_FLAGS = new Set(['--only', '--limit', '--workers', '--max-minutes-per-map']);
const KNOWN_FLAGS = new Set(['--force', ...VALUE_FLAGS]);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (KNOWN_FLAGS.has(a)) {
    if (VALUE_FLAGS.has(a)) {
      // A value flag without its value must not fall through to defaults
      // ('--only' alone would silently launch the FULL sweep).
      if (i + 1 >= argv.length) {
        console.error(`measure-all: ${a} is missing its value\n${USAGE}`);
        process.exit(1);
      }
      i++;
    }
    continue;
  }
  console.error(`measure-all: unrecognized argument '${a}'\n${USAGE}`);
  process.exit(1);
}

const only = flag('--only');
const force = argv.includes('--force');

function intFlag(name, { min, deflt }) {
  const v = flag(name);
  if (v === null) return deflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) {
    console.error(`measure-all: ${name} must be an integer >= ${min} (got '${v}')\n${USAGE}`);
    process.exit(1);
  }
  return n;
}
const workers = intFlag('--workers', { min: 1, deflt: 4 });
const limit = intFlag('--limit', { min: 0, deflt: null });
const maxMinutes = intFlag('--max-minutes-per-map', { min: 1, deflt: 20 });

if (only && !/^[a-z0-9-]+\/[a-z0-9-]+$/.test(only)) {
  console.error(`measure-all: --only must be <game>/<slug> (got '${only}')\n${USAGE}`);
  process.exit(1);
}

// ---- enumeration: the sitemap is the ground truth for "does a map exist" ---

const sitemap = await sitemapMaps();
const index = await loadIndex();

// sitemapMaps() yields canonical `game/slug` KEY STRINGS (the form MAPS and
// the size index are keyed by); split them once into the game/slug pair the
// per-map pipeline needs. MAP_RE guarantees one '/' per key.
const all = sitemap
  .map((key) => {
    const slash = key.indexOf('/');
    return { key, game: key.slice(0, slash), slug: key.slice(slash + 1) };
  })
  .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
let skipIndexed = 0;
let skipRegistered = 0;
const work = [];
for (const m of all) {
  const d = shouldSkip(m.key, { index, registry: MAPS, force });
  if (!d.skip) { work.push(m); continue; }
  if (d.reason === 'registered') {
    skipRegistered++;
    console.log(`measure-all: ${m.key}: skipped-registered (census-size.mjs owns registry maps)`);
  } else {
    skipIndexed++;
  }
}
console.log(
  `measure-all: ${all.length} sitemap maps: ${skipIndexed} skip-indexed` +
  (force ? ' (--force ignores complete entries)' : '') +
  `, ${skipRegistered} skip-registered, ${work.length} left`
);
// Prior refusals whose key still has no complete entry: they are inside
// `work` (a refusal never enters the index) and will retry, so name the count
// -- after a full sweep this line is the difference between "done" and "done
// except the N maps the log says need a human".
const inForce = refusalsInForce(await loadSweepLog(), index);
if (inForce.length) {
  console.log(`measure-all: ${inForce.length} prior refusal(s) still in force (${SWEEP_LOG_PATH}) -- they retry this run or need a human`);
}

let targets = work;
if (only) {
  const known = all.find((m) => m.key === only);
  if (!known) console.log(`measure-all: --only ${only} is not in the sitemap -- running it anyway (explicit request)`);
  const d = shouldSkip(only, { index, registry: MAPS, force });
  if (d.skip) {
    console.log(`measure-all: ${only}: skipped-${d.reason}` +
      (d.reason === 'indexed' ? ' (use --force to re-run)' : ' (registry maps are census-size.mjs territory)'));
    process.exit(0);
  }
  const [game, slug] = only.split('/');
  targets = [known ?? { key: only, game, slug }];
}
if (limit !== null) {
  targets = targets.slice(0, limit);
  console.log(`measure-all: --limit ${limit} -> ${targets.length} of ${work.length} maps`);
}
if (targets.length === 0) {
  console.log('measure-all: nothing to do');
  process.exit(0);
}

// ---- orchestration ----------------------------------------------------------

const startedAt = Date.now();
const tally = { done: 0, complete: 0, refused: 0 };
const durations = [];

// The maps API list, parsed once per run (ids do not drift mid-run; the 6h
// cache underneath still refreshes on disk for the next run).
let mapsListCache = null;
async function getList() {
  if (!mapsListCache) mapsListCache = JSON.parse(await mapsApiList());
  return mapsListCache;
}

// Index and sweep-log writes are serialized: two workers completing maps at
// the same moment must not load the same index snapshot, assign their own key
// and have the second save wipe the first's entry.
let writeChain = Promise.resolve();
function enqueueWrite(fn) {
  const run = writeChain.then(fn);
  writeChain = run.then(() => {}, () => {});
  return run;
}

function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ''}`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

// One line per finished map plus the running done/skipped/refused/left count
// (skipped is the enumeration's skip-indexed + skip-registered, a constant for
// the run) and a whole-run ETA from the finished maps' average duration.
function runLine() {
  const finished = tally.done + tally.refused;
  const left = targets.length - finished;
  const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
  const eta = avg > 0 ? fmtDur((avg * left) / workers) : '?';
  console.log(
    `measure-all: done=${tally.done} skipped=${skipIndexed + skipRegistered}` +
    ` refused=${tally.refused} left=${left}` +
    `  elapsed=${fmtDur(Date.now() - startedAt)}  eta=${eta}`
  );
}

async function refuse(m, reason, detail) {
  tally.refused++;
  const at = new Date().toISOString();
  console.log(`${m.key}: REFUSED ${reason}${detail ? ` -- ${detail}` : ''}`);
  await enqueueWrite(() => appendSweepLog([{ key: m.key, reason, at }]));
  runLine();
}

async function processOne(m) {
  const t0 = Date.now();
  const deadline = t0 + maxMinutes * 60_000;
  const guard = () => {
    if (Date.now() > deadline) {
      throw new SweepRefusal('budget-exceeded', `per-map wall budget of ${maxMinutes} min exceeded`);
    }
  };
  try {
    // 1. id + seed from the API list/detail. The id is optional -- a map
    // whose page loads needs no id for tiles (only media degrades); a map
    // with neither id nor page has no seed and is refused, never guessed.
    let id = null;
    try {
      const list = await getList();
      id = findMapsEntry(list ?? [], m.game, m.slug)?.id ?? null;
    } catch (err) {
      console.log(`${m.key}: maps API list unavailable (${err.message}) -- continuing page-only`);
    }
    let apiSeed = null;
    if (id) {
      try {
        apiSeed = seedOfDetail(await mapDetail(id));
      } catch (err) {
        console.log(`${m.key}: map detail unavailable (${err.message}) -- seeding from the page only`);
      }
    } else {
      console.log(`${m.key}: no maps-API entry -- no id (media census will read mediaBytes: null unless a saved payload exists)`);
    }

    // 2. tile sets: the page is primary, the candidate probe is the fallback.
    const page = await pageTileSets(m.game, m.slug);
    const seeds = [];
    for (const s of [apiSeed, page?.start]) {
      if (s && !seeds.some((k) => k.lng === s.lng && k.lat === s.lat)) seeds.push(s);
    }
    let sets = page?.sets ?? null;
    let setsProbed = false;
    if (!sets) {
      if (!seeds.length) {
        return await refuse(m, 'no-seed', 'page unreachable and no API seed to probe with');
      }
      setsProbed = true;
      console.log(`${m.key}: page unusable -- probing candidate tile sets at the seed (entry will carry setsProbed: true)`);
      sets = await probeTileSets({
        tilePath: `${m.game}/${m.slug}`,
        seed: seeds[0],
        concurrency: WORKER_CONCURRENCY,
        deadlineAt: deadline,
      });
      if (!sets.length) {
        return await refuse(m, 'no-sets', 'page unreachable and no candidate set answered at the seed');
      }
    }
    const mapTilePath = `${m.game}/${m.slug}`;
    for (const s of sets) {
      if (s.tilePath && s.tilePath !== mapTilePath) {
        console.log(`${m.key}: WARNING: set '${s.name}' pattern prefix ${s.tilePath} differs from ${mapTilePath} -- using the pattern's`);
      }
    }

    // 3. the rect, then 4. the census -- both under the wall budget's guard.
    const disc = await discoverRect({ tilePath: mapTilePath, sets, seeds }, {
      concurrency: WORKER_CONCURRENCY,
      deadlineAt: deadline,
      onInfo: (msg) => console.log(`${m.key}: ${msg}`),
    });
    if (disc.refused) return await refuse(m, disc.refused, disc.detail);

    const sweepMap = {
      key: m.key, game: m.game, slug: m.slug, id,
      tilePath: mapTilePath,
      rect: disc.rect, zoomMin: disc.zoomMin, zoomMax: disc.zoomMax,
      tileSets: disc.sets,
    };
    console.log(`${m.key}: rect @z${disc.zoomMax} x${disc.rect.minX}..${disc.rect.maxX} y${disc.rect.minY}..${disc.rect.maxY}` +
      ` (${disc.heads.probed} HEADs, ${disc.heads.errors} errors, ${disc.sets.length} sets)`);
    const tiles = await censusTiles(sweepMap, { concurrency: WORKER_CONCURRENCY, guard });
    if (tiles.total === 0) return await refuse(m, 'empty-plan', 'the discovered rect produced 0 planned tiles');
    if (tiles.errors > tiles.total * 0.01) {
      return await refuse(m, 'head-errors', `${tiles.errors}/${tiles.total} tiles failed after retries (>1%)`);
    }
    if (tiles.errors > 0) console.log(`${m.key}: ${tiles.errors} tiles failed after retries (<=1%); they contribute 0 bytes`);

    const media = await censusMedia(sweepMap, { concurrency: WORKER_CONCURRENCY, guard });
    const entry = sweepEntry({
      tiles,
      media,
      setsProbed,
      axisOrder: Object.fromEntries(disc.sets.map((s) => [s.name, s.order])),
    });
    await enqueueWrite(async () => {
      const idx = await loadIndex();
      idx[m.key] = entry;
      await saveIndex(idx);
    });
    tally.done++;
    if (entry.complete) tally.complete++;
    durations.push(Date.now() - t0);
    console.log(`${m.key}: DONE tiles=${entry.tilesBytes} bytes / ${entry.tileCount} tiles (${entry.absentTiles} absent)` +
      `, media=${entry.mediaBytes === null ? 'unmeasured' : `${entry.mediaBytes} bytes / ${entry.mediaCount} urls`}` +
      `, total=${entry.totalBytes}, complete=${entry.complete}`);
    runLine();
  } catch (err) {
    if (err instanceof SweepRefusal) return await refuse(m, err.reason, err.detail ?? err.message);
    // An unexpected throw is a defect in this script, not a fact about the
    // map -- record it as a refusal so the log names the map, but print the
    // stack: a 775-map unattended run cannot afford to swallow defects.
    console.error(`${m.key}: UNEXPECTED ERROR`);
    console.error(err);
    return await refuse(m, 'error', err?.message || String(err));
  }
}

let next = 0;
await Promise.all(
  Array.from({ length: Math.min(workers, targets.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= targets.length) return;
      await processOne(targets[i]);
    }
  })
);

console.log(
  `measure-all: finished in ${fmtDur(Date.now() - startedAt)} -- ${tally.done} measured` +
  ` (${tally.complete} complete, ${tally.done - tally.complete} media-incomplete),` +
  ` ${tally.refused} refused (recorded in ${SWEEP_LOG_PATH})`
);
