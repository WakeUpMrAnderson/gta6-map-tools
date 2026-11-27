#!/usr/bin/env node
// Rebuild src/lib/maps.generated.json offline from what is already on disk.
//
// The generated registry is gitignored machine state (knowledge/configuration.md),
// so a machine that loses the file silently forgets every hub-added map while
// its out/ manifests and viewer payloads survive. This tool rebuilds each
// entry from exactly two local sources -- the mirror manifest
// (out/manifests/<game>/<slug>.json: page, mapId, rect, tileSets) and the
// viewer payload (out/viewer/maps/<game>/<slug>/overlay.json: title, zoomMin,
// zoomMax, zUsable, axis, rect, tileSets) -- with zero network. A fetch-kill
// is armed first, so a clean exit is itself the proof that nothing was fetched.
//
// Never write a knowingly unverified entry: manifest.rect and payload.rect
// must agree, manifest.tileSets and payload.tileSets must agree, and every
// field the registry needs must be present -- anything else is SKIPPED with a
// loud line, never guessed. Hand-written MAPS keys that the PREVIOUS generated
// file did not carry are never rebuilt either (a human entry is authoritative).
// On re-runs the previous file supplies its own keys, so the hand-written set
// stays exactly the hand-written set.
//
// Output is the previous format (serve.mjs writes the same shape): 2-space
// JSON, no trailing newline, keys sorted. entries + skipped always equals the
// manifest candidates walked, and each skipped line says why it was skipped.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { outPath } from '../lib/paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { GENERATED, MAPS } from '../lib/maps.mjs';

// A MAPS key absent from the previous generated file was written by a human
// into maps.mjs -- rebuildable only if the previous file itself carried it.
export function handwrittenKeys(mapsKeys, prevKeys) {
  const prev = new Set(prevKeys);
  return new Set(mapsKeys.filter((k) => !prev.has(k)));
}

const sameRect = (a, b) =>
  !!a && !!b && ['minX', 'maxX', 'minY', 'maxY'].every((f) => a[f] === b[f]);
const sameSets = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

// One manifest + payload pair -> the registry entry, or the reason it must not
// be written. Field names and order match the ready-to-paste entry measure.mjs
// prints and serve.mjs wrote.
export function buildEntry({ game, slug, manifest, payload }) {
  const required = [
    ['manifest.mapId', manifest?.mapId],
    ['manifest.page', manifest?.page],
    ['manifest.rect', manifest?.rect],
    ['manifest.tileSets', manifest?.tileSets],
    ['payload.title', payload?.title],
    ['payload.zoomMin', payload?.zoomMin],
    ['payload.zoomMax', payload?.zoomMax],
    ['payload.zUsable', payload?.zUsable],
    ['payload.axis', payload?.axis],
    ['payload.rect', payload?.rect],
    ['payload.tileSets', payload?.tileSets],
  ];
  const missing = required.filter(([, v]) => v == null).map(([f]) => f);
  if (missing.length) return { ok: false, reason: `missing ${missing.join(', ')}` };
  if (!sameRect(manifest.rect, payload.rect)) {
    return { ok: false, reason: `rect disagrees: manifest ${JSON.stringify(manifest.rect)} vs payload ${JSON.stringify(payload.rect)}` };
  }
  if (!sameSets(manifest.tileSets, payload.tileSets)) {
    return { ok: false, reason: `tileSets disagree: manifest [${manifest.tileSets}] vs payload [${payload.tileSets}]` };
  }
  return {
    ok: true,
    entry: {
      id: manifest.mapId,
      game,
      slug,
      title: payload.title,
      pageUrl: manifest.page,
      tilePath: `${game}/${slug}`,
      tileSets: manifest.tileSets,
      axis: payload.axis,
      zoomMin: payload.zoomMin,
      zoomMax: payload.zoomMax,
      zUsable: payload.zUsable,
      rect: manifest.rect,
    },
  };
}

// Walk manifestsRoot, rebuild every non-hand-written entry. Pure (no output,
// no writes) so the test can drive it against tmpdir fixture trees.
export function rebuildAll({ manifestsRoot, overlaysRoot, mapsKeys, prev }) {
  const excluded = handwrittenKeys(mapsKeys, Object.keys(prev ?? {}));
  const entries = {};
  const skipped = [];
  if (!existsSync(manifestsRoot)) return { entries, skipped };
  for (const game of readdirSync(manifestsRoot).sort()) {
    const gameDir = path.join(manifestsRoot, game);
    if (!statSync(gameDir).isDirectory()) continue;
    for (const f of readdirSync(gameDir).sort()) {
      if (!f.endsWith('.json')) continue;
      const slug = f.slice(0, -'.json'.length);
      const key = `${game}/${slug}`;
      if (excluded.has(key)) {
        skipped.push({ key, reason: 'hand-written in MAPS and absent from the previous generated file -- human entry is authoritative' });
        continue;
      }
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(path.join(gameDir, f), 'utf8'));
      } catch (e) {
        skipped.push({ key, reason: `manifest unreadable: ${e.message}` });
        continue;
      }
      const overlayPath = path.join(overlaysRoot, game, slug, 'overlay.json');
      let payload;
      try {
        payload = JSON.parse(readFileSync(overlayPath, 'utf8'));
      } catch (e) {
        skipped.push({ key, reason: `payload ${overlayPath} unreadable: ${e.message}` });
        continue;
      }
      const built = buildEntry({ game, slug, manifest, payload });
      if (built.ok) entries[key] = built.entry;
      else skipped.push({ key, reason: built.reason });
    }
  }
  return { entries, skipped };
}

export async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  if (argv.some((a) => a !== '--dry-run')) {
    console.error('usage: node src/pipeline/regenerate-registry.mjs [--dry-run]');
    return 1;
  }
  // The one network guarantee: after this line a request throws, so success
  // proves the rebuild was purely local (build-catalog.mjs --offline pattern).
  globalThis.fetch = () => { throw new Error('offline: network disabled'); };

  // maps.mjs treats an unparseable generated file as absent (its own catch {});
  // this tool does the same rather than refusing to run on corrupt state.
  let prev = {};
  if (existsSync(GENERATED)) {
    try {
      prev = JSON.parse(readFileSync(GENERATED, 'utf8'));
    } catch (e) {
      console.log(`WARNING: previous ${GENERATED} unreadable (${e.message}); treating as empty`);
    }
  }
  if (!existsSync(outPath('manifests'))) {
    console.error('out/manifests not found -- run from the repo root');
    return 1;
  }

  const { entries, skipped } = rebuildAll({
    manifestsRoot: outPath('manifests'),
    overlaysRoot: outPath('viewer', 'maps'),
    mapsKeys: Object.keys(MAPS),
    prev,
  });
  for (const { key, reason } of skipped) console.log(`SKIP ${key}: ${reason}`);
  const body = JSON.stringify(entries, null, 2);
  if (dryRun) {
    console.log(`--dry-run: would write ${Object.keys(entries).length} entries to ${GENERATED}`);
  } else {
    await writeFileAtomic(GENERATED, body);
    console.log(`wrote ${GENERATED} (${Object.keys(entries).length} entries)`);
  }
  console.log(`REGISTRY-REBUILT entries=${Object.keys(entries).length} skipped=${skipped.length}`);
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(await main(process.argv.slice(2)));
