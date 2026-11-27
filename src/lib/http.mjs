// HTTP helpers: one place for retries, bounded concurrency and progress.
import { HEADERS, RETRIES } from './config.mjs';

/**
 * Fetch with retries on network errors and 5xx.
 * 403 is NOT retried: the CDN is S3-backed and answers 403 AccessDenied for
 * keys that simply do not exist, so 403 is a definitive "missing", not a failure.
 * 701 is NOT retried here either: the WAF's page/API refusal is paced by
 * fetchPageWithRetry below (20s/40s between attempts), not this loop's
 * sub-second backoff -- retrying it in both loops would triple every request.
 */
export async function fetchWithRetry(url, { retries = RETRIES, fetchImpl = fetch, ...init } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers: HEADERS,
        ...init,
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status >= 500 && res.status !== 701 && attempt < retries) {
        await res.arrayBuffer().catch(() => {});
        await sleep(300 * attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(400 * attempt);
    }
  }
  throw lastErr ?? new Error(`failed: ${url}`);
}

/**
 * Fetch a mapgenie.io page/API url, retrying ONLY HTTP 701 (the WAF's
 * non-browser-client refusal) around fetchWithRetry. The refusal is
 * transient, not a verdict -- measured 2026-11-05: the same Node client
 * through the same proxy passed at 21:24 and ate three consecutive 701s over
 * ~15s at ~22:00, with a real browser passing in between -- and the 701 body
 * is 0 bytes and immediate, so a retry is cheap. Returns the final response
 * WHATEVER it is: callers keep their own semantics (measure's WAF_HINT exit,
 * fetch-data's hint, pageTileSets' null fallback); non-701 statuses pass
 * through on the first try and network errors still throw from
 * fetchWithRetry's policy. Page/API origins ONLY -- the tile CDNs must never
 * get this loop: their 403 is S3 AccessDenied for a key that does not exist
 * (definitive absence, the rule fetchWithRetry documents), and three extra
 * requests per absent tile would burn the census budget on every run.
 */
export async function fetchPageWithRetry(url, { attempts = 3, waits = [20_000, 40_000], fetchImpl = fetch } = {}) {
  let res;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(waits[attempt - 1] ?? waits[waits.length - 1]);
    res = await fetchWithRetry(url, { fetchImpl });
    if (res.status !== 701) return res;
  }
  return res;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Backoff for resilientFetch, measured 2026-10-23: the CDNs serve ~34 HEAD/s
// at concurrency 16 with zero errors, so failures are blips, not load-shedding
// -- small, bounded waits (1s, 2s, 4s) absorb a dropped connection without
// risking a run that outlives a caller's timeout.
export const RESILIENT_BACKOFF_MS = [1_000, 2_000, 4_000];

/**
 * Fetch under the census policy: bounded retries with explicit timeouts.
 *
 * - Node fetch has NO default timeout, so every attempt carries an
 *   AbortSignal.timeout -- a bare fetch can hang the whole census.
 * - Up to `attempts` tries with RESILIENT_BACKOFF_MS waits on timeout, 5xx and
 *   network errors (ECONNRESET etc.).
 * - 403/404 are definitive and returned immediately, never retried: the CDN is
 *   S3-backed and answers 403 AccessDenied for keys that simply do not exist,
 *   so 403 means "absent", not "blocked" (rule from fetchWithRetry above).
 * - `fetchImpl` is injectable so the policy is unit-testable offline
 *   (test/size-index.test.mjs drives it with a fake fetch).
 *
 * Callers choose the timeout: 30s for CDN HEAD/GET, 60s for mapgenie.io API
 * calls (the main site can be slow or WAF-refuse with HTTP 701).
 */
export async function resilientFetch(url, {
  fetchImpl = fetch,
  timeoutMs = 30_000,
  attempts = 3,
  backoffMs = RESILIENT_BACKOFF_MS,
  ...init
} = {}) {
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 403 || res.status === 404) return res;
      if (res.status >= 500 && attempt < attempts - 1) {
        await res.arrayBuffer().catch(() => {});
        await sleep(backoffMs[attempt] ?? RESILIENT_BACKOFF_MS[attempts - 1]);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < attempts - 1) {
        await sleep(backoffMs[attempt] ?? RESILIENT_BACKOFF_MS[attempts - 1]);
      }
    }
  }
  throw lastErr ?? new Error(`failed: ${url}`);
}

/**
 * HEAD one CDN url and classify it for the census.
 * Returns { kind: 'size', bytes } | { kind: 'absent' } | { kind: 'error' }:
 * 200 with a numeric Content-Length -> size (HEAD Content-Length is
 * byte-equal to the tile file, verified 68/68 sampled tiles); 403/404 ->
 * absent (S3 AccessDenied for a missing key, contributes 0 bytes); anything
 * else after the retries, including a 200 without Content-Length (which could
 * not produce an exact total), -> error.
 */
export async function headSize(url, opts = {}) {
  try {
    const res = await resilientFetch(url, { method: 'HEAD', ...opts });
    if (res.status === 200) {
      // Headers.get() returns null when absent, and Number(null) is 0 -- a
      // naive Number() cast would classify a Content-Length-less 200 as an
      // exact 0 bytes. Accept only a real digit string.
      const len = res.headers.get('content-length');
      if (len !== null && /^\d+$/.test(len.trim())) {
        return { kind: 'size', bytes: Number(len) };
      }
    } else if (res.status === 403 || res.status === 404) {
      return { kind: 'absent' };
    }
    return { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

/** Map over items with at most `limit` in flight. Preserves order. */
export async function pmap(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        try {
          out[i] = await fn(items[i], i);
        } catch (err) {
          out[i] = { __error: err };
        }
      }
    })
  );
  return out;
}

/** Simple stderr progress line that stays on one row. */
export function progress(label, done, total, startedAt) {
  const pct = total ? ((done / total) * 100).toFixed(1) : '0.0';
  const secs = (Date.now() - startedAt) / 1000;
  const rate = done / (secs || 1);
  const eta = rate > 0 ? ((total - done) / rate).toFixed(0) : '?';
  process.stderr.write(
    `\r  ${label}: ${done}/${total} (${pct}%)  ${rate.toFixed(1)}/s  eta ${eta}s   `
  );
  if (done === total) process.stderr.write('\n');
}