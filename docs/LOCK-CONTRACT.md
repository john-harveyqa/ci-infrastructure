# verify-guard lock contract

The shared contract behind `@harvieux/verify-guard` (ci-infrastructure#2). AoP, Harvey and ATC
consume one implementation — this repo's `src/guard.mjs` — so in practice nobody re-implements this.
It is written down anyway because the lock is **host state shared by every repo**: a repo that
pinned an old version, or a hand-rolled script that took the lock, must still interoperate. Change
this document and `src/guard.mjs` together, and treat any change to the path or record schema as a
major version.

## Why it exists (measured)

| when | repo | what happened |
| --- | --- | --- |
| 2026-10-17 | Harvey#1429 | `secret-spawn-guard.test.ts` timed out at 30000ms at load **29.98** (3.0/core) while an **AoP** verify ran in another checkout. 41.6s and 68.7s under that load, 6.9s idle, 196/196 passing, no code change. The failure crossed repositories. |
| 2026-10-18 | Harvey#1429 | Three consecutive verify runs failed on timeouts alone; worst was three failures in one file at load **22.80** (2.3/core) where the file is 308/308 in 50.79s isolated. CI passed every commit. |
| 2026-10-16 → 18 | ATC#586 | **11 of 36** complete ATC verify captures (31%) failed on `gitlab-ci-provenance.test.ts`, file wall time 95.5–190.8s against a ~42s idle happy path. Reported as `expected null to be +0`. Load 48 on 10 cores at one reconstruction, from three concurrent local verifies (ATC, AoP, Harvey). |
| 2026-10-18 | aop#311 | `supabase-migrations` (a required gate) failed twice on container health deadlines at 318s and 348s, passing on retry; load 14.08 on 10 cores at the 348s failure. Runner jobs — not covered by the lock, classifiable by the annotation. |

The binding contention is **local verify vs local verify, across repos** (ATC's evidence on
Harvey#1429). A per-repo lock, or a lock whose only counterparty is a runner job, would not have
prevented any of the failures above.

## Lock path

```
~/.cache/harvieux-dev/verify.lock
```

One file per host user, outside every repository. Not configurable through the environment: a lock
whose path each repo could choose is not one lock.

## Holder record

The lock file is created with `O_CREAT | O_EXCL` (`openSync(path, "wx")`) — creation *is* the
acquisition — and contains one line of JSON with exactly these fields:

```json
{"pid":12345,"repo":"/Users/…/Harvey","command":"pnpm verify:steps","startedAt":"2026-10-18T21:00:00.000Z"}
```

| field | type | meaning |
| --- | --- | --- |
| `pid` | number | PID of the guard process (not the child). Required: a record without a numeric `pid` is malformed. |
| `repo` | string | `process.cwd()` of the guard — the checkout running the verify. Shown to a waiting run. |
| `command` | string | The wrapped command, space-joined. Shown to a waiting run. |
| `startedAt` | string | ISO-8601 time the guard started (before any wait). Used for the max-hold steal. |

Followed by a single `\n`. Readers must tolerate unknown extra fields; writers must not add any
without a version bump.

## Acquire, wait, steal, release

1. **Try to create** the file exclusively. Success → lock held.
2. **Exists** → read the holder. It is **stale** — and is unlinked, then step 1 retried — when any of:
   - the record is absent, empty or malformed (an unreadable lock that blocked every future run is
     worse than a lost race);
   - `process.kill(pid, 0)` reports the PID is gone (`ESRCH`; `EPERM` counts as alive);
   - `startedAt` parses and is more than **90 minutes** old (`MAX_HOLD_MS`). An unparseable
     `startedAt` with a live PID is *not* stale.
3. **Live holder** → announce once on stderr who holds it (`repo`, `command`, `pid`) and how to skip,
   then poll every 2s.
4. **Wait budget exceeded** (default **45 minutes**, `HARVIEUX_VERIFY_WAIT_MS`; unparseable or
   negative values fall back to the default) → proceed **unserialized** and say so. Fail-open: the
   guard never blocks a run indefinitely.
5. **Release** after the child exits — only if the record still names this PID (a takeover may have
   handed the lock to someone else).

Every one of these paths is announced on stderr. A run is never silently serialized or silently not
serialized.

## When the lock is skipped

| condition | lock | annotation |
| --- | --- | --- |
| `CI`, `GITLAB_CI` or `GITHUB_ACTIONS` set (any non-empty value) | skipped | runs |
| `HARVIEUX_VERIFY_NO_LOCK` set (any non-empty value) | skipped | runs |
| otherwise | taken | runs |

**CI is skipped deliberately.** Runner jobs execute on this same host; a CI job waiting on a lock a
local run holds would stall a pipeline behind a person, which is worse than the contention. The
reason a run was not serialized is printed in its annotation.

`HARVIEUX_VERIFY_NO_LOCK` replaces Harvey's branch-local `HARVEY_VERIFY_NO_LOCK`, which is **not**
honoured: one configuration surface for every repo.

## Degrade, never refuse

The guard **never refuses to run**, at any load (operator decision, ci-infrastructure#2: this host is
busy by design, and a refusal would be routed around).

Instead, after the lock is resolved: if the 1-minute load at start is **≥ 2.0 per core** and
`VITEST_MAX_WORKERS` is unset or empty, the guard exports `VITEST_MAX_WORKERS = max(1, floor(cores /
2))` into the **child's** environment (the caller's is not mutated) and announces it on stderr and in
the annotation. An existing `VITEST_MAX_WORKERS` is the caller's choice and is never overridden, and
`HARVIEUX_VERIFY_NO_DEGRADE=1` declines the export entirely; either way the annotation records that
the degrade was declined and why. Applies in CI too — same behaviour everywhere. Cores are
`os.availableParallelism()`.

One caveat vitest 4 adopters must know: `VITEST_MAX_WORKERS` **overrides the config file's own
`maxWorkers`**, upward as well as downward. A run whose config deliberately pins a low worker count
(the shape of Harvey's `maxForks: 1` heavy-CLI job) must set `HARVIEUX_VERIFY_NO_DEGRADE=1` for that
invocation, or the degrade could raise it under load — the opposite of its purpose.

See **Known gaps** for what this variable does and does not reach.

## Annotation

Every run, CI included, ends with a block on stderr, every line prefixed `verify-guard:` so one grep
extracts it from a tee'd log:

```
verify-guard: ── load profile ──
verify-guard: host: 10 cores · elapsed 145s · exit 1 · lock held, waited 12s for it
verify-guard: 1-min load: start 8.10 · peak 22.03 at t=120s · median 14.20 · p95 21.70 · end 12.40
verify-guard: peak 2.20x cores (contended) · 87% of 16 samples above 1.00x
verify-guard: peak load per 60s: 11.2 18.9 22.0
verify-guard: degraded: exported VITEST_MAX_WORKERS=5 (start load 2.10x cores)
verify-guard: this run FAILED at 2.20x cores, the range where the measured false failures occurred …
verify-guard: TRIAGE: …
verify-guard: The 1-minute average lags …
```

The 1-minute load is sampled every 10s from the moment the lock is resolved. Per-core verdicts:
**quiet** < 1.0 ≤ **busy** < 2.0 ≤ **contended**. A start line is also printed before the child runs,
so a run killed before it finishes still has its starting load on record.

The guard does not read the child's output, so it never claims a failure *was* contention — it
supplies the load and the triage key, and the reader classifies.

## Triage key

Classify a suspect failure by **what it asserts about**, not by whether an assertion is attached.

**Load-sensitive** — re-run the file isolated before concluding anything:

- An assertion about a process's **liveness**: `status: null`, a timeout, an exit code with no
  diagnostic. ATC#586's `AssertionError: expected null to be +0` is this — `spawnSync` killed the child
  on its timeout and returned `status: null`. There *is* an assertion attached.
- An assertion over a **measurement of the machine**: elapsed time, CPU progress, throughput.
  Harvey#1429 run 3's `expected 890 to be greater than 1000` asserted that a child accumulated more
  than 1000ms of CPU; at 7.91 per core it got 890ms.
- A **worker RPC timeout with zero failed tests**: `[vitest-worker]: Timeout calling "onTaskUpdate"`
  (Harvey#1431). vitest names no test at all.

**Evidence of a defect at any load** — an assertion about a process's **output** or a computed value.

> The earlier key — "a timeout with no assertion attached" — is **wrong** and must not be written down
> anywhere. On ATC's evidence it would have discarded all eleven of the cases it was built for, because
> a killed child surfaces as an assertion about its exit status. Likewise "a failed assertion is
> evidence of a defect" (Harvey's first annotation wording) is wrong for measurement-of-the-machine
> assertions.

## Known gaps

- **Runner-vs-runner and runner-vs-local contention is not prevented.** The CI skip is deliberate
  (above), so the lock arbitrates local verifies only. aop#311's three failures and Harvey's
  `light:delivery` vs `light:verify` overlap (Harvey#1395) were all runner jobs; the annotation
  classifies them, the lock cannot prevent them.
- **vitest worker RPC timeouts** (`Timeout calling "onTaskUpdate"`, Harvey#1431) can fail a run with
  **zero failed tests**. Harvey#1431's two instances happened with the lock held and `waited 0s` — the
  load came from runner jobs. The annotation classifies these; the lock cannot prevent them.
- **The degrade variable reaches vitest 4 only.** Since 1.0.1 the guard exports `VITEST_MAX_WORKERS`
  (operator decision on ci-infrastructure#4, 2026-10-19): vitest 4 (ATC 4.1.8, AoP 4.1.10) honours it;
  vitest ≤ 3 ignores it entirely, so on Harvey (3.2.6, `forks` pool) the degrade is announced but
  inert until Harvey reaches vitest 4. `VITEST_MAX_FORKS` was rejected deliberately: it overrides the
  config file's values, so exporting it would *raise* Harvey's deliberate `maxForks: 1` heavy-CLI run —
  and the same override semantics are why vitest 4 adopters with pinned-low worker counts need
  `HARVIEUX_VERIFY_NO_DEGRADE` (see "Degrade, never refuse"). 1.0.0 shipped `VITEST_MAX_THREADS`,
  which nothing read; it is gone, not aliased.
- **Not yet recorded:** active colima profiles and concurrent runner jobs, which ci-infrastructure#2
  lists alongside load. 1.0.0 records load and cores only.
- **Green runs leave no per-file margin.** vitest's default non-TTY reporter prints a file's wall time
  only when it fails (ATC's finding on Harvey#1429), so the annotation's load figures are the only
  timing context a passing run keeps.
