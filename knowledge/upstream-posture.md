# Upstream blocking posture

The reference for anti-blocking / anonymization decisions: what was
considered, what it would cost, and the observations that would change any
verdict. Born from the 2026-11-07 ideas discussion — ideas-only, no code was
written for anything marked deferred or rejected here.

---

## The decision rule

**Build a defense only when (observed problem) × (mitigation confidence) >
(new failure modes added).**

Every defense must name **the observation that would justify it**. A defense
without a named trigger is security theater that ships real failure modes:
cached poison outlives a refused request, a false-positive integrity check
causes the traffic spike it was hiding, attribution converts an IP ban into
an account ban, and complexity bought before an adversary exists is paid for
with every future run.

## Measured facts (the observed problem, as of 2026-11-05/07)

- The WAF (mapgenie.io only) refuses non-browser **TLS fingerprints** with
  HTTP 701 — headers are cosmetic, the handshake is the tell.
- The refusal is **transient and flaky**: the same Node client through the
  same proxy passed at 21:24 (hub log, 2026-11-05) and took three
  consecutive 701s at ~22:00 over ~15s; a real browser passed between
  attempts. Windows are minutes-long, not permanent.
- The tile and media CDNs — **99% of the archive's bytes** — never 701.
  Only the page + data API are gated.
- Landing defenses (this branch): `fetchPageWithRetry` — bounded 701 retry,
  3 attempts over ~60s, on the page/API call sites (`f5dcf0f`, extended to
  `mapDetail` in `cacbda0`); manual browser capture as the human fallback
  (verified live during the castlevania diagnosis); page caches
  (`page-map-data.json`) so re-runs rarely need the page at all.

## Current posture (what is justified today)

The ~60s retry + the manual browser fallback + the caches is the **entire
justified defense**. Nothing further is built until a trigger below fires.

## The six approaches considered

### 1. TLS / protocol identity (browser-grade fetch)

**Idea:** route page/API fetches through a client whose TLS/HTTP2 fingerprint
is byte-identical to Chrome (curl-impersonate family), or through a real
browser — undetectable at the handshake layer, since blocking it means
blocking the site's real users.

**Foot-guns:** curl-impersonate tooling is shaky on Windows and fights Node's
TLS stack (a new native dependency); headless automation carries its own
tells (`navigator.webdriver = true`, missing plugins) — "undetectable by
construction" is true of the TLS layer only; **attribution**: driving the
user's own Chrome profile brings real cookies, so a ban costs the account,
while a fresh profile is a brand-new cookieless visitor every time (its own
signal).

**Verdict: deferred.** Trigger: chronic 701 windows that the ~60s retry does
not absorb. The clean form is a real-Chrome headless fetch helper
(`chromePath` in settings.json — the policy's second external-tool exception
after sharp), NOT a TLS-spoofing library.

### 2. Egress diversity (rotating proxies / VPN endpoints / Tor)

**Idea:** multiple egress points so per-IP bans cannot stop the project.

**Foot-guns:** rotation defends against IP bans only — not fingerprints, not
behavior; Tor exits are widely blocked by Fastly-class CDNs; commercial
rotating pools add cost and third-party trust.

**Verdict: rejected outright.** Today's threat is fingerprinting, not IP
bans. Trigger: observed per-IP bans on the proxy endpoint.

### 3. Behavioral realism (fetch-order shaping, pacing jitter)

**Idea:** the tile plan is the most fingerprintable thing in the project — no
human requests a perfect rectangle of tiles in row-major order. Shuffle
order, add jitter, humanize sessions.

**Foot-guns:** uniform-random scatter at 10/s is **also** inhuman — it
defeats the naive exact-rectangle signature but says nothing about
volume/rate analysis, what a real detector uses; non-seeded shuffles destroy
run-to-run reproducibility (must be seeded from the map key); and
camouflage-as-evidence changes the project's posture from obvious-but-
harmless to deliberate evader.

**Verdict: deferred.** Trigger: evidence of behavioral/rate-based detection
on the tile CDN. Today the tile CDN does none.

### 4. Shrink the WAF'd surface (architectural)

**Idea:** the page + data API are ~kilobytes and near-static — drive the
WAF'd surface toward zero: measure from saved pages (`--page`, the
fetch-data pattern), prefer saved payloads before API fetches, fetch pages
through a real browser on the rare refresh.

**Foot-guns:** **the cached-challenge poison** — a helper that saves whatever
it got would cache a WAF challenge page and poison the `--page` fallback
forever; the rule is cache only after successful `extractMapData`, never on
failure. Chrome becomes load-bearing (auto-updates on Windows = a moving
target the add pipeline depends on) — keep the direct-fetch path as
fallback, never a single door. The attribution trade from #1 applies to the
profile choice.

**Verdict: the only build-now item — and conditionally.** The 60s retry plus
manual capture already cover the observed windows; this is convenience and
resilience, not necessity. Trigger: adds becoming frequent enough that the
manual fallback is a chore, or the retry visibly absorbing windows badly.
Its TLS work (#1) comes free with the same helper.

### 5. Integrity: pyramidal consistency checks

**Idea:** "interfere" includes poisoning — serve wrong tiles instead of 403s.
Decode 4 children with sharp, mean-downsample, compare to the decoded parent
within a JPEG tolerance; a new `pyramidMismatch` verify bucket.

**Foot-guns:** children are independently JPEG-compressed, so the check
lives on a tuned tolerance — **and the tolerance is untunable without a
poison sample to calibrate against**. Too tight: healthy maps flagged → mass
re-downloads (self-DoS + the exact adversarial traffic signature being
hidden). Too loose: decoration. Exhaustive mode is ~46k decodes ≈ 15+ min;
sharp becomes load-bearing in verification on fresh clones without
node_modules. Coverage is narrow anyway: the existing size-vs-manifest check
already catches size-changing poisoning — this buys only same-size
poisoning, from an adversary that has never acted.

**Verdict: rejected until observed — and unbuildable until then, because the
threshold cannot be tuned without a live poison sample.** Trigger: a
detected poisoned tile (which is also the moment a calibration sample
exists). Note the existing detectors that stand: JPEG SOI/EOI + size
cross-check vs manifest.

### 6. Archive-now triage (strategic)

**Idea:** anonymization cannot beat authentication — if tiles move behind
signed URLs, everything above is worth zero. Prioritize archiving at-risk
content.

**Foot-guns:** "at-risk" ranking is speculation (no signal exists for
impending auth-gating); and urgency culture pushes toward bulk-measuring
hundreds of maps — `measure-all` on this dev machine is the documented
never-do (sustained proxied Node load gets silently killed here; VPS only).

**Verdict: process, not code.** The triage is a human priority decision; the
one rule is to never let urgency push the sweep onto the dev machine.

## The pattern (why this file exists)

Every defense above adds a failure mode that can hurt more than the 701s it
defends against. The mitigations are specific and cheap — cache only on
valid extract, seed every shuffle, fresh profile by default, opt-in deep
verify, keep two doors — but they are part of any future build, not polish.
And the deepest catch is strategic: the harder the evasion, the more the
operator escalates (auth, legal, account-level measures). For a personal-
scale, rate-limited archive, "look exactly like the one real user you are"
is both the strongest and the most de-escalating posture.

## Triggers, in one table

| Observation | Unlocks |
| --- | --- |
| Chronic 701 windows surviving the ~60s retry | #4/#1 real-Chrome fetch helper |
| Per-IP bans on the proxy endpoint | #2 egress diversity |
| Rate/behavior-based refusals on the tile CDN | #3 order shaping |
| A detected poisoned tile | #5 pyramid check (finally tunable) |
| Signed-URL auth on tiles | nothing — the answer is "already archived" |

## Cross-references

- `lessons.md` — "A declaration is not a measurement" (the trust-shaped
  sibling of the sampled-probe lesson).
- `tile-pipeline.md` — the served zoom ladder (the case that surfaced this).
- `configuration.md` — the 701 section (the retry's user-facing behavior).
