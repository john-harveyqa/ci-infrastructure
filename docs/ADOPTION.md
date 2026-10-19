# Adopting @harvieux/verify-guard

One implementation, consumed identically by AoP, Harvey and ATC (ci-infrastructure#2): same
invocation, same output shape, same configuration surface. The lock only works once every repo on
the host takes it — a lock with one participant arbitrates nothing — so partial adoption is not a
smaller version of the fix.

> **The `v1.0.0` tag is cut after the MR that introduces this package merges.** Until it exists, the
> install command below fails. Do not pin to a branch name in the meantime: a branch moves under the
> lockfile's feet.

## 1. Add the dependency

```bash
pnpm add -D 'git+https://gitlab.com/harvieux-enterprises-group/ci-infrastructure.git#v1.0.0'
```

This adds `"@harvieux/verify-guard": "git+https://…#v1.0.0"` to `devDependencies`; `pnpm-lock.yaml`
pins the resolved commit. Zero runtime dependencies and no install scripts, so nothing needs adding
to `onlyBuiltDependencies`. Requires Node ≥ 20.

## 2. Route verify through it

Rename the existing chain to `verify:steps` and make `verify` the guarded entry point:

```jsonc
{
  "scripts": {
    "verify": "verify-guard pnpm verify:steps",
    "verify:steps": "<whatever verify ran before>"
  }
}
```

Keep teeing verify output under the raw-output capture rule — the annotation is on stderr, so capture
with `2>&1`:

```bash
rtk proxy pnpm verify 2>&1 | tee ~/.cache/claude-raw-logs/<repo>/$(date +%F)-<slug>.log | tail -40
grep 'verify-guard:' ~/.cache/claude-raw-logs/<repo>/<file>.log   # the load profile, on its own
```

## 3. Annotate runner jobs too

The lock is skipped under CI by design, but the annotation is the half that reaches runner-job
failures (aop#311's three were all runner jobs). Wrap each job's heavy command the same way:

```yaml
script:
  - pnpm exec verify-guard pnpm test
```

## 4. CI access to this private repo — prerequisite (ci-infrastructure#5)

`ci-infrastructure` is **private**, and its CI/CD job-token inbound allowlist currently contains only
itself. A consumer's CI `pnpm install` cannot fetch the dependency until both of these are done:

1. **Operator, once:** add `atc`, `aop` and `Harvey` (or the group) to ci-infrastructure's
   *Settings → CI/CD → Job token permissions* allowlist.
2. **Each consumer's CI, before `pnpm install`:**
   ```yaml
   - test -n "$CI_JOB_TOKEN" && git config --global url."https://gitlab-ci-token:${CI_JOB_TOKEN}@gitlab.com/".insteadOf "https://gitlab.com/"
   ```
   **Never run this on the host.** The `test -n` guard is not decoration: run with `CI_JOB_TOKEN`
   unset it writes `gitlab-ci-token:@gitlab.com` (an empty credential) into the *user's* global
   gitconfig, silently breaking every later fetch and push to the rewritten URL. This happened
   during adoption on 2026-10-19 — the host's pushes to ci-infrastructure failed with
   `HTTP Basic: Access denied` until the stray entry was removed with
   `git config --global --unset-all 'url.…insteadof'`. In CI containers the global config is
   ephemeral, but on a shell executor (or the host) it persists.

Locally, the HTTPS URL authenticates through whatever git credential helper serves gitlab.com
(`glab auth setup-git` configures one). Verify the first CI install in each repo explicitly — the
fetch path for private git dependencies is the part of this most likely to differ from expectation.

## Configuration surface

| variable | effect |
| --- | --- |
| `HARVIEUX_VERIFY_NO_LOCK=1` | skip the lock for this run (still annotated) |
| `HARVIEUX_VERIFY_WAIT_MS=<ms>` | lock wait budget before proceeding unserialized; default 2700000 (45 min) |
| `VITEST_MAX_WORKERS=<n>` | if already set, the degrade rule leaves it alone |
| `HARVIEUX_VERIFY_NO_DEGRADE=1` | never export the degrade variable — for runs whose config pins a low worker count, which `VITEST_MAX_WORKERS` would override upward |
| `CI` / `GITLAB_CI` / `GITHUB_ACTIONS` | set by the runner; skips the lock |

Nothing else is configurable, deliberately. Contract details: [LOCK-CONTRACT.md](LOCK-CONTRACT.md).

## Per-repo migration notes

- **Harvey** — `tools/verify-guard.mjs` and `tools/verify-guard.test.ts` on
  `feature/1429-verify-contention-guard` are superseded by this package. `HARVEY_VERIFY_NO_LOCK` and
  `HARVEY_VERIFY_WAIT_MS` become `HARVIEUX_VERIFY_NO_LOCK` / `HARVIEUX_VERIFY_WAIT_MS`; the old names
  are not honoured. Annotation wording changed: the triage line no longer says "a failed assertion is
  evidence of a defect" (Harvey#1429's own correction).
- **ATC** — `scripts/verify-load-profile.mjs` is superseded. Its statistics are all carried over, but
  the block moves from **stdout** to **stderr**, its header changes from `── verify load profile (#586)
  ──` to `verify-guard: ── load profile ──`, and the start/end line format changes. Anything that
  greps the old header needs updating. Sampling stays at 10s.
- **AoP** — new adoption. AoP's verify was the measured load *source* of the 2026-10-17 cross-repo
  failure, so AoP taking the lock is what makes the lock function.
- **All three** — since 1.0.1 the degrade exports `VITEST_MAX_WORKERS` (ci-infrastructure#4): live on
  ATC and AoP (vitest 4), inert on Harvey until vitest 4. vitest 4 repos with a config-pinned low
  worker count on specific runs should set `HARVIEUX_VERIFY_NO_DEGRADE=1` for those runs; see
  LOCK-CONTRACT.md, "Degrade, never refuse".
