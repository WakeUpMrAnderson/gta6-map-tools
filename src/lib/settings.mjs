// Downloader proxy setting (BACKLOG 2d): settings.json at the repo root is
// the single source of truth for the environment every spawned download step
// runs with. Shell HTTP_PROXY is deliberately ignored for spawns --
// auto-detection from the inherited environment was the thing that did not
// work reliably, so "settings wins" means an unset proxy here really sends
// the child direct: the shell's proxy variables are stripped, not inherited.
//
// readSettings() parses the file leniently -- missing, malformed or empty
// degrades to "no proxy" and never throws -- so a broken settings file can
// never take a download down with it. spawnEnv() merges the setting into a
// child env: with a proxy set the child gets NODE_USE_ENV_PROXY=1 (Node only
// honours proxy variables when the flag is in the same process), the proxy on
// HTTP_PROXY/HTTPS_PROXY, and NO_PROXY=localhost,127.0.0.1 so the hub's own
// localhost polls can never be routed through it; with none set the proxy
// variables are deleted instead. The lowercase twins are always deleted too:
// some shells export them lowercase and Node's proxy lookup prefers them,
// which would silently defeat both the override and the clear.
//
// Pure and dependency-free so test/settings.test.mjs can pin the merge table.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const NO_PROXY_LOCAL = 'localhost,127.0.0.1';

/** Read <root>/settings.json -> { proxy, downloadConcurrency, errorLog, dataDir }. Never throws. */
export function readSettings(root) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, 'settings.json'), 'utf8'));
    const proxy = typeof parsed?.proxy === 'string' && parsed.proxy.trim()
      ? parsed.proxy.trim()
      : null;
    // BACKLOG 11: parallel map downloads, capped at 2 (user decision -- 2
    // maps x the mirror's internal tile parallelism is the acceptable load).
    const downloadConcurrency = Number.isFinite(parsed?.downloadConcurrency)
      ? Math.min(2, Math.max(1, Math.floor(parsed.downloadConcurrency)))
      : 1;
    // The warn/error log defaults ON (user decision): failures must land in
    // the file unless the user explicitly silences them.
    const errorLog = parsed?.errorLog !== false;
    // The archive root relocation (BACKLOG 11): absolute path of the out/
    // tree. Resolved here so a relative setting cannot depend on which
    // directory a caller happened to run from.
    const dataDir = typeof parsed?.dataDir === 'string' && parsed.dataDir.trim()
      ? path.resolve(parsed.dataDir.trim())
      : null;
    return { proxy, downloadConcurrency, errorLog, dataDir };
  } catch {
    return { proxy: null, downloadConcurrency: 1, errorLog: true, dataDir: null };
  }
}

/**
 * Child env for one spawn: starts from baseEnv (never mutates it), then
 * applies the setting. NO_PROXY is pinned to localhost in both branches so a
 * proxy can never swallow the server's own local API traffic.
 */
export function spawnEnv(baseEnv, settings) {
  const env = { ...baseEnv };
  if (settings?.proxy) {
    env.HTTP_PROXY = settings.proxy;
    env.HTTPS_PROXY = settings.proxy;
    env.NODE_USE_ENV_PROXY = '1';
  } else {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.NODE_USE_ENV_PROXY;
  }
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.no_proxy;
  env.NO_PROXY = NO_PROXY_LOCAL;
  // The relocated archive root reaches every child the same way the proxy
  // does: per-spawn from settings, so a move applies without a restart.
  if (settings?.dataDir) env.OUT_DIR = settings.dataDir;
  else delete env.OUT_DIR;
  return env;
}
