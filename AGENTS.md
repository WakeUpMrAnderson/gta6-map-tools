# Token-efficient terminal output

- Prefer `rtk` equivalents for supported Git, search, and diagnostic commands when they provide the information needed.
- Use normal commands when exact, complete output is required.
- Do not use summaries as a substitute for reading source code when debugging requires exact details.
- Do not pipe or transform command output in a way that hides errors or exit codes.

# Dependency policy

- Zero runtime dependencies by default: Node builtins plus the repo's own `src/lib/` modules. The repo deploys as `git clone` + node — no `npm install`, no lockfile, no supply chain — and the test suite (~200 ms) depends on that.
- A dependency must save something **measured**, not imagined. The one exception on the books: `sharp` for PNG→WebP pin images (~a third of the archive, BACKLOG 6). SOCKS proxy support stays out while the HTTP proxy form works.
- Dev-only tooling (lint, formatters) is exempt but must not leak into runtime paths.

# Verification

- Before pushing: run `node --test test/*.test.mjs` — plus the P0 feature harness `node --test test/hub-features.test.mjs`, which boots a throwaway server against the real archive and asserts the user-facing behaviors in `knowledge/feature-map.md` (the rubric; update it with every feature).
- Site-sourced degradations (skipped marker sheets, 0-pin APIs, vacuous extent checks, refused extensions) go to `out/.state/errors.log` via `src/lib/errors.mjs` — never only into transient job logs.
- Every behavior row in the feature map carries its last-verified stamp; a fix or feature updates the row, or it is unverified.
