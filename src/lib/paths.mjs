// The archive root resolver (BACKLOG 11): every production path under the
// mirror's `out/` tree goes through here, so the hub's output-directory
// setting relocates the whole tree in one place. Children receive the root
// as OUT_DIR env (spawnEnv in lib/settings.mjs reads settings.json per
// spawn); with no setting the default stays the repo's `out/`, anchored to
// the process cwd exactly like the literals this module replaced.
//
// Callers that run WITHOUT the hub's per-spawn OUT_DIR -- a bare
// `node src/pipeline/mirror.mjs` (the documented CLI form), a direct serve
// boot, the test suite -- still have to see the relocated tree, so outRoot()
// falls back to settings.json's dataDir before the repo default. Without
// this those callers silently kept targeting the repo's out/ after the
// archive moved (measured 2026-11-09: two suite tests ENOENT'd on
// out/viewer while the real tree lived elsewhere). readSettings never
// throws, so a broken settings file degrades to the repo default.
//
// Probes (src/probes/) deliberately keep their cwd-relative literals: they
// are one-off measurement scripts tied to the repo checkout, not pipeline.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings } from './settings.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * The resolver, pure and injectable so test/paths.test.mjs can pin the
 * precedence without touching the machine's settings file: OUT_DIR env wins
 * over everything, then settings.json's dataDir, then the repo's `out/`
 * anchored to `cwd`. An empty-string env var counts as unset -- spawning
 * shells sometimes export it empty (seen in CI wrappers).
 */
export function resolveOutRoot({ env = {}, settings = null, cwd = process.cwd() } = {}) {
  const configured = env.OUT_DIR;
  if (configured) return path.resolve(cwd, configured);
  const { dataDir } = settings ?? {};
  return dataDir ? path.resolve(dataDir) : path.resolve(cwd, 'out');
}

export function outRoot() {
  return resolveOutRoot({ env: process.env, settings: readSettings(REPO), cwd: process.cwd() });
}

export const outPath = (...parts) => path.join(outRoot(), ...parts);
