// Append-only error log: <archive root>/.state/errors.log, one JSON object per
// line. Lives in lib/ since 2026-11-17: the pipeline scripts log their own
// degradations into it (skipped marker sheets, vacuous extent verification,
// refused extensions) -- the same durable file the hub's Diagnostics reads,
// whichever process surfaces the problem.
//
// Deliberately a file rather than in-memory state: a crash or a restart must
// not lose the reason a download failed. The hub reads it through
// /api/errors, and `run logs` shows the server's own stdout/stderr alongside.
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { outPath } from '../lib/paths.mjs';
import { readSettings } from '../lib/settings.mjs';
import path from 'node:path';

const DIR = outPath('.state');
const FILE = path.join(DIR, 'errors.log');
const MAX_LINES = 5000;

/** Record one failure. Never throws: logging must not mask the original error. */
export async function logError(kind, err, meta = {}) {
  return logEntry('error', kind, String(err?.message ?? err), meta);
}

/**
 * Record one warning (BACKLOG 11): verify gaps, partial fetches, refused
 * conversions, skipped catalog refreshes — the "worked, but not perfectly"
 * tier that used to vanish into transient log lines. Same file, same
 * format, `level: 'warn'`.
 */
export async function logWarn(kind, message, meta = {}) {
  return logEntry('warn', kind, message, meta);
}

async function logEntry(level, kind, message, meta) {
  // The user-level kill switch (settings.json errorLog, default ON): when
  // off, nothing is written — the hub's log surfaces still carry the text.
  try {
    if (!readSettings(process.cwd()).errorLog) return null;
  } catch {}
  const entry = {
    at: new Date().toISOString(),
    level,
    kind,
    message: String(message ?? '').split('\n')[0].slice(0, 500),
    ...meta,
  };
  try {
    await mkdir(DIR, { recursive: true });
    await appendFile(FILE, JSON.stringify(entry) + '\n');
  } catch {
    // disk full or read-only: the caller still gets to report its own failure
  }
  return entry;
}

/** Newest-last lines, capped. Returns [] when nothing has failed yet. */
export async function readErrors(limit = 200) {
  let text;
  try {
    text = await readFile(FILE, 'utf8');
  } catch {
    return [];
  }
  const lines = text.split('\n').filter(Boolean);
  if (lines.length > MAX_LINES) {
    await writeFile(FILE, lines.slice(-MAX_LINES).join('\n') + '\n').catch(() => {});
    lines.splice(0, lines.length - MAX_LINES);
  }
  const tail = limit > 0 ? lines.slice(-limit) : lines;
  return tail.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { at: null, kind: 'unparsed', message: line.slice(0, 500) };
    }
  });
}

/** Truncate the log. The file is kept so the next append has a target. */
export async function clearErrors() {
  await mkdir(DIR, { recursive: true }).catch(() => {});
  await writeFile(FILE, '').catch(() => {});
}
