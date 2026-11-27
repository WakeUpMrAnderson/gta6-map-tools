# Lessons

What this project taught about verifying work — mostly learned the hard way.

---

## A sampled probe cannot establish a boundary

The single most expensive mistake.

The tile extent was measured by probing a **step-4 sparse grid**. It returned
`x8144..8172 y8152..8168` = 493 tiles per layer. The truth was `x8128..8191 y8131..8189`
= 3,776 tiles. **The measured rect captured 13% of the map.**

The sampling looked rigorous — it queried a regular grid, not a few random points. It
just couldn't distinguish "the map ends here" from "the map has a gap there, and I
happened to sample the gap." Hallownest's content blob has exactly that kind of
concavity.

**Ring expansion** — expanding outward from known-good tiles until a full ring is absent
— is exhaustive, and it took two minutes to write.

> If a boundary matters, measure it exhaustively. There is no cheap version of this.

Corollary: a negative result from sampling ("nothing there") is much weaker evidence than
a positive one. Sampling can only prove presence, never absence.

---

## Data completeness ≠ correct rendering

**The lesson that cost the most.**

`verify: 10154/10154 tiles present (100.0%)` was true for most of the project while the
map rendered visibly broken at every zoom but z14. Those are independent claims:

- **Complete** — the bytes are on disk
- **Correct** — they're drawn in the right place at the right size

I verified the first, repeatedly and rigorously, and treated it as evidence about the
second. It wasn't. The tiles were all present and all drawn — 4× too far apart, off the
edge of the screen.

Worse: there *was* a correct explanation for the visible symptom (the site genuinely
ships void padding). Having a plausible cause is dangerous — it stops you looking for the
real one.

> Verify the thing you actually care about. "All the data arrived" is not "it works".

---

## Feedback from two different environments was one bug

The most expensive confusion in this project was not a bug — it was a **category error in
my own diagnosis**, caused by merging two unrelated failure surfaces.

The user tested the viewer two ways:

1. opening `out/viewer/index.html` **directly from disk** (`file://`)
2. browsing to **http://localhost:8899/viewer/index.html**

These fail differently, and I never separated them:

| | `file://` | `http://` |
|---|---|---|
| tile `<img>` loads | yes | yes |
| `fetch('overlay.json')` | **blocked** (opaque origin) | works |
| legend + pins | **silently absent** | present |

So feedback gathered under `file://` was evidence about overlays; feedback under `http://`
was evidence about rendering. I read both as evidence about *rendering*, and spent a long
stretch chasing a tile-placement bug using screenshots that were, in part, showing a
correctly-rendering map with its overlays missing.

Neither report was wrong. They were about different things, and I averaged them.

> When a bug report spans two environments, **record which environment produced it** before
> theorising. "Broken on file://" and "broken on http://" are different bugs with
> different causes, and merging them guarantees a wrong diagnosis of both.

This also explains why the legend `fillStyle` leak mattered more than it looks: it filled
the viewport with translucent colour, so the two failure surfaces were rendered
simultaneously in every screenshot, and neither could be read cleanly.

---

## Instrument the thing, don't look at it

Every screenshot-based judgment in this project was unreliable. The screenshots were
always plausible, because a broken map still looks like a dark map.

What actually found the bug:

```js
const orig = ctx.drawImage.bind(ctx);
ctx.drawImage = function (img, x, y, w, h) { calls.push({ x, y, w, h }); return orig(...arguments); };
```

Then measuring the actual delta between consecutive `x` values. The number said
**1024px**. The expectation said **64px**. A 4× error is not a judgement call.

`window.__viewer.setView/getView` was built for the same reason — so tests could set an
exact zoom and read back exact state instead of eyeballing screenshots.

> When a check is important, make it produce a number. A number can't be argued with;
> a screenshot can.

---

## Cross-check a striking coincidence

The unit bug's error factor is `2^(Z_MAX - z)` — 4× at z12. Separately, I'd been
computing that the void blob covered roughly 4× less area than its bounding rect at
exactly the zoom I was testing.

That was the bug **matching my own diagnostic arithmetic**, and I wrote it off as the
padding explaining the symptom. When a number you computed independently matches a
number you didn't expect, that's a lead, not a confirmation.

---

## A correct explanation is not the true explanation

`assemble-check.mjs` proved, correctly and exhaustively, that the void padding comes from
the site: 3342 blank tiles, one md5, byte-identical on the live CDN.

Every claim in that script was true. **The conclusion drawn from it was still wrong**,
because it answered "why is there black space?" while the actual question was "why are
tiles not appearing where they should?"

Both things were true. Padding explained the black. The unit bug explained the missing
tiles inside the black. Stopping at the first true answer is the failure mode.

---

## When a diagnostic contradicts a verified count, the diagnostic is wrong

A script reported **54 missing in-coverage tiles**, contradicting
`verify: 10154/10154`. I retracted it and re-derived with exact arithmetic
(`window-truth.mjs`) — which returned **0**.

The retraction is preserved in commit `bb79af8`'s message rather than quietly squashed,
because the history is more useful than a clean-looking log.

> Two measurements disagreeing means at least one is wrong. Prefer the one with the
> stronger derivation, and say which.

---

## A subagent's finding is a hypothesis

An agent reported the CDN was access-blocked. It was conflating `403 AccessDenied` (S3's
answer for a key that doesn't exist) with a real access block. In-range coordinates
returned `200`.

The finding *sounded* expert and was wrong. Cheap empirical disambiguation —
`check-access.mjs` — settled it in one run.

The flip side: the same delegation process **did** find the critical unit bug that I
missed. Not every agent claim is bad, and neither is every agent claim reliable. Verify
both ways.

---

## Generality is not free

The first design discovered tile bounds for any MapGenie map. It stalled on map 4 of a
10-map sample, and the planner kept emitting a stale 10,922-tile block.

For a **personal, non-distributed, single-map** archive, the flexible version was strictly
worse: more code, slower, and wrong in ways that were hard to diagnose.

The hardcoded rectangle is not a limitation to apologise for. It's the cheapest thing that
can be correct.

> Build for the actual requirement. Generality is a cost paid by someone, usually you.

---

## Small scope, checked changes

Every substantive fix in the git history is a separate commit with a specific message —
including the retraction and the partial-fix-that-didn't-work. Two of the eighteen commits
exist purely to record that something I believed turned out to be false.

That record is the reason the bug history in
[bugs-and-fixes.md](bugs-and-fixes.md) can be written honestly rather than reconstructed
from memory. Commit `8fe039b` ("Make pins legible") sits next to the later fix that
revealed pins were never the problem — and the contrast is the point.

---

## If it can't be tested, at least make it measurable

There was **no automated test suite** in this project for most of its life. That was the
clearest gap, and the critical bug is exactly what an automated test would have caught:

```js
// What should have existed from the start
const pitch = onScreenDeltaBetweenAdjacentTiles(z);
assert.ok(Math.abs(pitch - TILE * 2**(z - Z_MAX)) < 1, `bad pitch at z${z}`);
```

Everything was verified by ad-hoc scripts I ran once, by hand. That works — until the
next regression, which nothing will catch.

The gap is closed now: `test/coord-conversions.test.mjs` (commit `7d45dfe`) transcribes
every historical bug as a mutant the suite must reject — 15 tests, 61 checks, 7 mutants,
~90 ms, zero dependencies. See [coordinate-tests.md](coordinate-tests.md). The lesson
still governs everything the suite doesn't reach: make the check produce a number.

---

## Losing the site must not mean losing the archive

For one day in 2026-10, the main site refused **every** non-browser client — Node `fetch`
and `curl` alike, with any headers — HTTP 701 across the board
([bugs-and-fixes.md](bugs-and-fixes.md)). The header workaround that had beaten the
earlier 403s did nothing: a `User-Agent` string is not the only thing a WAF can
fingerprint, and one that reads the TLS handshake does not care what headers you send.

What saved the day was the shape of the dependency graph plus the block being temporary,
not anything done under pressure: the tile and media CDNs are different hosts and never
stopped answering, and the refusal lifted by itself the next day. The only blocked
requests were the two `mapgenie.io` calls that fetch legend data — and there was a capture
path that needs the site once, from a real browser, then never again
(`src/pipeline/fetch-data.mjs --page/--api`).

> Assume a source can start refusing you without warning and without any header you can
> change. Keep dependencies split across hosts where reality allows it, and keep an
> archive-time fallback that survives losing the site entirely.

---

## Re-fetch the source and diff against the archive

The mirror is a snapshot of a moving site, and `verify: 10154/10154` says nothing about
whether upstream has moved since. The cheap check: re-fetch through the ordinary path and
diff the counts. On 2026-10-08 the re-fetch matched the archive **exactly** — 979 pins
(638 with descriptions, 191 with images), 18 root regions, a 40,535-byte marker sprite
([bugs-and-fixes.md](bugs-and-fixes.md)).

That is not proof the data is *right* — counts can agree and both be wrong, the same way
`10154/10154` was true while the map rendered broken. It rules out a different and
otherwise invisible failure: upstream drift. And it costs one script run and five numbers,
most of which `src/pipeline/fetch-data.mjs` prints anyway.

> Identical counts are cheap confidence. Re-fetch and diff periodically; don't wait for a
> suspicion.

---

## A plan item is only as credible as its source

A work plan for this project said "mirror the Godhome map" — on the strength of
a web search. Measurement said otherwise: `https://mapgenie.io/hollow-knight/maps/godhome`
returns 404, the sitemap's 2,384 `<loc>` entries contain zero "godhome" mentions,
and `src/pipeline/list-maps.mjs` shows hallownest as hollow-knight's only map. Godhome is
perfectly real — as a region *inside* map 725 (region id 3229 in the hallownest
data already in the archive). The map the plan asked for does not exist.

This is the sibling of "A subagent's finding is a hypothesis" above: a
confident-sounding claim walked into the plan unverified, where it would have
become work. One sitemap fetch and one status code settled it — the episode is
recorded with the onboarding steps in
[tile-pipeline.md](tile-pipeline.md#adding-another-map).

> A plan inherits the confidence of its sources. Anything a plan tells you to
> build, check against the thing itself first — a search result is a lead, not a fact.

---

## Existence is not verification

The resumable download skipped any tile whose path existed, and `verifyDisk()`
counted it as present. The download path accepted any body whose first two bytes
were `FF D8`. A JPEG keeps its SOI when the connection drops mid-transfer, so a
truncated tile passed both gates — and once on disk it was trusted by every
later run. Zero-byte files passed too.

Two checks were being treated as one. `existsSync` answers "is there a file
here", not "is this file whole"; `FF D8` answers "did the response start", not
"did it finish". Both are cheap, both look like verification, and neither is.

**The test that was missing is the one the format already provides.** A complete
JPEG ends with `FF D9`. Reading the last two bytes costs the same as reading the
first two.

> Verification means checking the property you actually depend on. If a file must
> be complete, check its end, not its presence.

Sibling of "Data completeness ≠ correct rendering" above: same shape, one layer
down — the bytes are there, but "there" was never the claim that mattered.
Fixed in commit `fdb5d38` ([bugs-and-fixes.md](bugs-and-fixes.md)).

---

## An error nobody looks at is not an error

`fdb5d38` added a call to `onDiskComplete()` and never defined the function.
Every download then threw a `ReferenceError` on its first line — and every
download reported `saved=0 skipped=0 absent=0 failed=0`.

Zero is what a crash looks like when the error is discarded. `pmap()` traps a
per-item throw into `{__error}` so one bad tile cannot kill a batch, and
`downloadPlan()` never read the array back. The safety net that keeps one
failure from taking down the run also made every failure invisible.

The fix was two lines — define the function, and inspect the results — but
only after noticing that *every counter was zero*, which is the tell. A real
download of 5461 tiles cannot take 0 seconds.

> A helper that catches errors must have its catch **read** by someone. If
> nothing consumes the value, the catch is a black hole, and the symptom it
> produces is a plausible-looking zero.

Corollary, and the more general form: **a number that is too good to be true
is evidence.** `saved=0` after 247 seconds of work, `0/5461` after a
successful measurement, `0 failed` on a network that just misbehaved — these
are not measurements, they are the absence of measurements. Compare against
the scale of the work before believing a zero.

---

## A 403 is a claim about the key, not about you

The marker sprite fetch returned 403 for onimusha and 200 for hollow-knight.
The natural reading — "the site blocked that game" — was wrong on both counts.

S3 answers `403 AccessDenied` for a key that does not exist, exactly as it
would for a real denial. The actual difference was in the **path**: the
version segment (`/markers/v38/`) is part of the address, and it differs per
game. The page already carried the real URL in `MARKER_IMAGES_URL`; the code
had been constructing one by hand.

The user noticed the contradiction before I did: the same URLs opened fine in
a browser on the same network. That is the strongest evidence available, and
it points at *the request*, not at the network.

> When a status code says "denied", check what the requesting party actually
> asked for. Compare against the URL the site itself uses, not against your
> guess of it. A block and a typo are indistinguishable from the status code
> alone.

---

## A concurrency helper's results are a contract

`pmap` returns `out[i] = await fn(items[i], i)`, or `{__error}` if `fn` threw.
`src/pipeline/measure.mjs` reads that array and exits 1 on the first error — deliberately,
with a comment saying a swallowed per-tile error must never look like an
empty ring.

`downloadPlan` used the same helper and read nothing. The two call sites had
drifted apart, and the one without the check was the one that shipped broken.

> When you use a helper that swallows errors, the check that consumes them is
> part of the helper's contract, not an optional extra at each call site. When
> the contract is not in one place, it will be forgotten in one place.

---

## A declaration is not a measurement

`castlevania-belmonts-curse/streets-of-paris` (2026-11-05): the page declared
`max_zoom: 15`; a sibling field, `tiles_max_zoom: 14`, named the real top; the
CDN 403'd every z15 tile while serving z14 exactly where the live site
fetches it. `measure.mjs` trusted the declaration, spiralled 32 rings at z15
(~4,600 HEADs), and refused a map whose content sits one zoom down.

The sampled-probe lesson above was about sampling SPACE. This one is about
sampling TRUST: the declaration was not a guess — it was the site's own
config, structured and specific, which is exactly why it felt safe to read
one field and build on it. The fix (`src/lib/zooms.mjs`) probes a
hint-priority candidate list and measures the served ladder rung by rung;
declarations only ORDER the probes, they never decide the fact.

> Any external declaration — a page field, an API response, a manifest — is a
> hypothesis until a probe confirms it. Let declarations choose WHERE to
> verify, never WHETHER.

## The probe that measures the requester (2026-11-07)

The tile-CDN investigation produced three stacked probe failures before the
evidence was real: bare curl (the Fastly WAF 403s headerless requests),
missing the `/games/` prefix the site's own bundle prepends, and — the one
that mattered — no positive control, so even a WAF-passing probe series of
"tile absent" results described the requester, not the bucket. The wrong
verdict shipped in docs and was retracted the same session.

> A probe series of only negative results measures the requester. Every
> batch carries a verbatim positive control (a manifest key whose file is
> on disk), the exact headers the production fetcher sends, and the exact
> URL prefix production uses. All-negative-with-control-passing is the
> only trustworthy "absent".
