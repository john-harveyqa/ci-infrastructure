Private owned-runner checks for container isolation, resource limits and rootless Docker services. No application deployment.

## @harvieux/verify-guard

The shared host-contention guard for AoP, Harvey and ATC (ci-infrastructure#2). One command wraps a
repo's verify chain:

```bash
verify-guard pnpm verify:steps
```

It does three things, identically in every repo:

1. **Serializes local verifies across repos** with one host-level lock at
   `~/.cache/harvieux-dev/verify.lock` — bounded, fail-open wait; stale holders stolen; skipped under
   CI and by `HARVIEUX_VERIFY_NO_LOCK=1`.
2. **Degrades, never refuses.** At ≥ 2.0 per-core load on start it exports `VITEST_MAX_WORKERS` at half
   the cores (unless already set) and runs anyway.
3. **Annotates every run, CI included,** with the load it ran under — start/peak/median/p95/end, peak
   as a multiple of cores, share of samples above 1.00x, per-minute peaks — plus a triage key for
   failures under contention, so a timeout is classifiable without a re-run.

Zero runtime dependencies, Node ≥ 20, consumed as a pnpm git dependency.

- [docs/ADOPTION.md](docs/ADOPTION.md) — installing and wiring it into a repo
- [docs/LOCK-CONTRACT.md](docs/LOCK-CONTRACT.md) — lock path, record schema, steal rules, triage key, known gaps
- `src/guard.mjs` — implementation, with the measured evidence in its header
- `npm test` / `node --test` — unit tests (also run by the `verify_guard_tests` CI job on `owned-light`)

## Runner checks

`.gitlab-ci.yml` also verifies the owned runners' isolation: memory and CPU cgroup limits, no host
Docker socket, no host home directory, rootless Docker-in-Docker, and the build-only 4 GiB profile.
