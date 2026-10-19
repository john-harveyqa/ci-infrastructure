// Serialize local verify runs against each other across every repo on this host, and record the
// load every run ran under — the shared implementation for AoP, Harvey and ATC (ci-infrastructure#2).
//
// WHY. `pnpm verify` runs on the machine that also hosts the group's GitLab runners and the other
// repos' verify runs. Nothing arbitrated between them, so test timeouts fired on tests that are not
// slow, and a starved process reads exactly like a defect in whichever repo noticed it.
//
// MEASURED.
//   • 2026-10-17 (Harvey#1429): Harvey's secret-spawn-guard.test.ts timed out at 30000ms under load
//     29.98 (3.0 per core) while an AoP `pnpm verify` ran in another checkout — 41.6s and 68.7s under
//     that load, 6.9s with the machine free, 196/196 passing, no code change. The failure CROSSED
//     REPOSITORIES: AoP's verify broke Harvey's test.
//   • 2026-10-18 (Harvey#1429): three consecutive verify runs failed on timeouts alone; the worst
//     showed three failures in one file at load 22.80 (2.3 per core) where that file is 308/308 in
//     50.79s isolated. Two more exited 1 with ZERO failed tests on `[vitest-worker]: Timeout calling
//     "onTaskUpdate"` (Harvey#1431). CI passed every one of those commits.
//   • 2026-10-16 → 10-18 (ATC#586): 11 of 36 complete ATC `pnpm verify` captures (31%) failed on one
//     test, gitlab-ci-provenance.test.ts, at 95.5–190.8s file wall time against a ~42s idle happy
//     path. The killed child reported as `AssertionError: expected null to be +0` — an assertion, and
//     still a load artifact. Load 48 on 10 cores at one reconstruction, from three concurrent local
//     verifies in ATC, AoP and Harvey.
//
// THREE MECHANISMS, AND ONE OF THEM MUST NOT APPLY IN CI.
//
//   1. A HOST-LEVEL LOCK, taken by local verify runs only. The lock file lives under the user's home
//      rather than in a repo, because the binding contention is verify-vs-verify ACROSS repos. A
//      per-repo lock would not have seen the 2026-10-17 failure, nor any of ATC's eleven.
//
//      It is SKIPPED under CI. Runner jobs execute on this same host, so a CI job that waited on a
//      lock a local run holds would stall the pipeline behind a human. That failure is worse than the
//      one this fixes, so CI annotates and proceeds. Runner-vs-runner and runner-vs-local contention
//      is therefore NOT prevented here — it is recorded (mechanism 3).
//
//   2. DEGRADE, NEVER REFUSE. This host is busy by design; a guard that refused to run above a load
//      threshold would be routed around, and a lock an agent trivially bypasses is not a lock. When
//      the per-core load at start is already in the measured false-failure range (>= 2.0) and the
//      caller has not chosen a worker count (nor set HARVIEUX_VERIFY_NO_DEGRADE), VITEST_MAX_WORKERS
//      is exported to the child at half the cores. Announced on stderr. The run always proceeds.
//
//   3. LOAD ANNOTATION on every run, CI included. The 1-minute load is sampled through the run and
//      summarised on exit (start/peak/median/p95/end, peak as a multiple of cores, share of samples
//      above 1.00x, peak per 60s), which is what makes a failure classifiable without re-running
//      the suite to find out.
//
// WAITING IS BOUNDED AND FAIL-OPEN. A lock that outlives its holder would make verify unusable, so a
// dead PID is stolen immediately, a hold older than MAX_HOLD_MS is stolen with a warning, and a wait
// longer than the budget proceeds anyway and says so. Every one of those paths is announced on
// stderr: the point is that a run is never silently serialized or silently not serialized.
//
// The contract other implementations must honour (path, record schema, steal rules) is
// docs/LOCK-CONTRACT.md. Change the two together or not at all.

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { clearInterval, setInterval, setTimeout } from "node:timers";

/** Host-level, deliberately outside any repo: the contention this guards crosses repositories. */
export const LOCK_PATH = join(os.homedir(), ".cache", "harvieux-dev", "verify.lock");

/** A hold older than this is treated as abandoned. A verify that runs this long has other problems. */
export const MAX_HOLD_MS = 90 * 60 * 1000;

/** How long to wait for the lock before proceeding anyway, with a warning. */
export const DEFAULT_WAIT_MS = 45 * 60 * 1000;

/** Per-core load above which concurrent work is competing rather than coexisting. */
export const BUSY_PER_CORE = 1.0;
/** Per-core load at which the measured false failures occurred (2.3 and 3.0 per core). */
export const CONTENDED_PER_CORE = 2.0;

/** The 1-minute average barely moves faster than this; ATC's profile sampled at the same rate. */
export const SAMPLE_MS = 10_000;
export const BUCKET_S = 60;

/** Environment variables this guard reads. Generic names: the guard belongs to no one repo. */
export const ENV_NO_LOCK = "HARVIEUX_VERIFY_NO_LOCK";
export const ENV_WAIT_MS = "HARVIEUX_VERIFY_WAIT_MS";
export const ENV_NO_DEGRADE = "HARVIEUX_VERIFY_NO_DEGRADE";
export const DEGRADE_VAR = "VITEST_MAX_WORKERS";

/** availableParallelism respects affinity/cgroup limits where cpus() does not; fall back for safety. */
export function hostCores() {
  return typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
}

/**
 * Why this run does or does not take the host lock. Not serialized under CI: runner jobs execute on
 * this same host, and a CI job waiting on a lock held by a local run would stall the pipeline behind
 * a person. HARVIEUX_VERIFY_NO_LOCK is the operator's escape hatch for the same reason. Both still
 * annotate.
 */
export function lockMode(env = process.env) {
  for (const key of ["CI", "GITLAB_CI", "GITHUB_ACTIONS"]) {
    if (env[key]) return { serialize: false, reason: `skipped under CI (${key})` };
  }
  if (env[ENV_NO_LOCK]) return { serialize: false, reason: `skipped by ${ENV_NO_LOCK}` };
  return { serialize: true, reason: "lock requested" };
}

export function shouldSerialize(env = process.env) {
  return lockMode(env).serialize;
}

/**
 * The wait budget. An unparseable value falls back to the default rather than becoming NaN, which
 * would compare false against every elapsed time and turn the bounded wait into an unbounded one.
 */
export function waitBudgetMs(env = process.env) {
  const raw = env[ENV_WAIT_MS];
  if (raw === undefined || raw === "") return DEFAULT_WAIT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_WAIT_MS;
}

export function formatHolder({ pid, repo, command, startedAt }) {
  return `${JSON.stringify({ pid, repo, command, startedAt })}\n`;
}

/** Returns the holder record, or null when the file is absent, empty or unreadable as one. */
export function parseHolder(text) {
  if (!text || !text.trim()) return null;
  try {
    const h = JSON.parse(text);
    return typeof h?.pid === "number" ? h : null;
  } catch {
    return null;
  }
}

/**
 * Whether a lock may be taken over. A malformed record counts as stale: an unreadable lock that
 * blocked every future run would be worse than a lost race, and the takeover is announced.
 */
export function isHolderStale(holder, now, isAlive) {
  if (!holder) return true;
  if (!isAlive(holder.pid)) return true;
  const started = Date.parse(holder.startedAt ?? "");
  return Number.isFinite(started) && now - started > MAX_HOLD_MS;
}

/** Load as a multiple of available cores, which is what makes the number comparable across hosts. */
export function perCore(load, cores) {
  return cores > 0 ? load / cores : load;
}

export function loadVerdict(load, cores) {
  const pc = perCore(load, cores);
  if (pc >= CONTENDED_PER_CORE) return "contended";
  if (pc >= BUSY_PER_CORE) return "busy";
  return "quiet";
}

/**
 * Degrade, don't refuse. Returns what to export to the child, or why nothing is exported. An
 * existing VITEST_MAX_WORKERS is the caller's explicit choice and is never overridden, and
 * HARVIEUX_VERIFY_NO_DEGRADE declines the export entirely.
 *
 * Scope, stated plainly: vitest 4 (ATC, AoP) honours VITEST_MAX_WORKERS; vitest <= 3 (Harvey) ignores
 * it, so there the export is announced but inert. It also OVERRIDES a config file's own maxWorkers,
 * upward as well as downward — a run whose config pins a low count must set the no-degrade variable.
 * See docs/LOCK-CONTRACT.md, "Degrade, never refuse" and "Known gaps".
 */
export function degradeDecision({ env = process.env, startLoad, cores }) {
  const pc = perCore(startLoad, cores);
  if (pc < CONTENDED_PER_CORE) return { apply: false, perCore: pc, reason: "below threshold" };
  if (env[ENV_NO_DEGRADE]) return { apply: false, perCore: pc, reason: `${ENV_NO_DEGRADE} is set` };
  const existing = env[DEGRADE_VAR];
  if (existing !== undefined && existing !== "") {
    return { apply: false, perCore: pc, reason: `${DEGRADE_VAR}=${existing} already set` };
  }
  return { apply: true, perCore: pc, threads: Math.max(1, Math.floor(cores / 2)) };
}

/** The child's environment: the caller's, plus the degrade export when one applies. Never mutates. */
export function childEnv(env, decision) {
  return decision.apply ? { ...env, [DEGRADE_VAR]: String(decision.threads) } : env;
}

/** Summary statistics over {elapsed seconds, load} samples. At least one sample is required. */
export function summarize(samples, cores) {
  if (samples.length === 0) throw new Error("summarize needs at least one sample");
  const loads = samples.map((s) => s.load).sort((a, b) => a - b);
  const peak = samples.reduce((a, b) => (b.load > a.load ? b : a));
  const buckets = [];
  for (const s of samples) {
    const i = Math.floor(s.elapsed / BUCKET_S);
    buckets[i] = Math.max(buckets[i] ?? 0, s.load);
  }
  return {
    cores,
    samples: samples.length,
    start: samples[0].load,
    end: samples[samples.length - 1].load,
    peak: peak.load,
    peakAt: peak.elapsed,
    peakRatio: perCore(peak.load, cores),
    median: loads[Math.floor(loads.length / 2)],
    p95: loads[Math.min(loads.length - 1, Math.ceil(loads.length * 0.95) - 1)],
    overCores: samples.filter((s) => s.load > cores).length / samples.length,
    buckets: Array.from(buckets, (b) => b ?? 0),
  };
}

/**
 * `signal` wins over `code`: a killed child reports code null, and 128+signum is the shell
 * convention a caller already reads (130 for SIGINT). Neither reported is a failure, never a pass.
 */
export function exitCodeFor(code, signal) {
  if (signal) return 128 + (os.constants.signals[signal] ?? 0);
  return code ?? 1;
}

/**
 * The block a reader needs when a run goes red: what the load was, whether that is enough to explain
 * the failure, and how to tell. It deliberately does not claim the failure WAS contention — this
 * process does not read the child's output and so does not know which assertion failed.
 *
 * `lock` is the lock outcome: { serialized, reason, waitedMs }. `degrade` is degradeDecision()'s
 * result. Every line carries the `verify-guard:` prefix so one grep pulls the whole block from a
 * tee'd log.
 */
export function annotate({ exitCode, elapsedS, stats, lock, degrade }) {
  const n = (v) => v.toFixed(2);
  const v = loadVerdict(stats.peak, stats.cores);
  const lockLine = lock.serialized
    ? `lock held${lock.waitedMs > 0 ? `, waited ${Math.round(lock.waitedMs / 1000)}s for it` : ""}`
    : `NOT serialized — ${lock.reason}${lock.waitedMs > 0 ? ` after waiting ${Math.round(lock.waitedMs / 1000)}s` : ""}`;
  const degradeLine = degrade?.apply
    ? `degraded: exported ${DEGRADE_VAR}=${degrade.threads} (start load ${n(degrade.perCore)}x cores)`
    : degrade && degrade.reason !== "below threshold"
      ? `not degraded: ${degrade.reason}`
      : null;
  const lines = [
    "── load profile ──",
    `host: ${stats.cores} cores · elapsed ${Math.round(elapsedS)}s · exit ${exitCode} · ${lockLine}`,
    `1-min load: start ${n(stats.start)} · peak ${n(stats.peak)} at t=${Math.round(stats.peakAt)}s` +
      ` · median ${n(stats.median)} · p95 ${n(stats.p95)} · end ${n(stats.end)}`,
    `peak ${n(stats.peakRatio)}x cores (${v}) · ${Math.round(stats.overCores * 100)}% of ${stats.samples}` +
      " samples above 1.00x",
    `peak load per ${BUCKET_S}s: ${stats.buckets.map((b) => b.toFixed(1)).join(" ")}`,
  ];
  if (degradeLine) lines.push(degradeLine);
  if (exitCode !== 0 && v === "contended") {
    lines.push(
      `this run FAILED at ${n(stats.peakRatio)}x cores, the range where the measured false failures` +
        " occurred (Harvey#1429: 2.3 and 3.0 per core).",
      "TRIAGE: classify each failure by what it asserts. LOAD-SENSITIVE: a process's LIVENESS (a timeout," +
        " `status: null`, an exit code with no diagnostic — e.g. `expected null to be +0`), a measurement" +
        " of the MACHINE (elapsed time, CPU progress, throughput), or a worker RPC timeout with zero failed" +
        " tests (`Timeout calling \"onTaskUpdate\"`). Re-run those files isolated before concluding anything." +
        " An assertion about a process's OUTPUT or a computed value is evidence of a defect at any load.",
    );
  } else if (exitCode !== 0 && v === "busy") {
    lines.push("the machine was busy but below the range where the measured false failures occurred.");
  }
  lines.push(
    "The 1-minute average lags: read a bucket as the load around that minute, not at an instant." +
      " Context for judging a failure, not a verdict on it.",
  );
  return lines.map((l) => `verify-guard: ${l}`);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
};

function tryAcquire(lockPath, record) {
  mkdirSync(dirname(lockPath), { recursive: true });
  try {
    const fd = openSync(lockPath, "wx");
    writeSync(fd, formatHolder(record));
    closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    return false;
  }
}

function readHolder(lockPath) {
  try {
    return parseHolder(readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Take the lock, or report why not. Exported with an injectable path and poll interval so the
 * steal/wait paths can be exercised against a temp file; production callers use run().
 */
export async function acquire(record, { lockPath = LOCK_PATH, waitMs = DEFAULT_WAIT_MS, pollMs = 2000, log, isAlive = alive }) {
  const began = Date.now();
  let announced = false;
  for (;;) {
    if (tryAcquire(lockPath, record)) return { acquired: true, waitedMs: Date.now() - began };
    const holder = readHolder(lockPath);
    if (isHolderStale(holder, Date.now(), isAlive)) {
      log(`verify-guard: taking over a stale lock (${holder ? `pid ${holder.pid}` : "unreadable record"}).`);
      try {
        unlinkSync(lockPath);
      } catch {
        /* another run won the takeover; fall through and retry */
      }
      continue;
    }
    if (!announced) {
      log(
        `verify-guard: waiting — ${holder.repo ?? "another repo"} is running "${holder.command ?? "verify"}"` +
          ` as pid ${holder.pid}. Concurrent verifies are what ci-infrastructure#2 is about.` +
          ` Ctrl-C to abort, or set ${ENV_NO_LOCK}=1 to run unserialized.`,
      );
      announced = true;
    }
    if (Date.now() - began > waitMs) {
      log(`verify-guard: waited ${Math.round((Date.now() - began) / 1000)}s and proceeding ANYWAY, unserialized.`);
      return { acquired: false, waitedMs: Date.now() - began };
    }
    await sleep(pollMs);
  }
}

/** Only remove a lock this process still owns: a takeover may have handed it to someone else. */
export function release(record, lockPath = LOCK_PATH) {
  const holder = readHolder(lockPath);
  if (holder?.pid === record.pid) {
    try {
      unlinkSync(lockPath);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Run `argv` under the guard and resolve to its exit code. Never refuses on load; refuses only an
 * empty command (2). `lockPath`, `sampleMs` and `loadavg` are injection points for tests.
 */
export async function run(
  argv,
  {
    env = process.env,
    log = (m) => process.stderr.write(`${m}\n`),
    lockPath = LOCK_PATH,
    sampleMs = SAMPLE_MS,
    loadavg = () => os.loadavg()[0],
    cores = hostCores(),
  } = {},
) {
  if (argv.length === 0) {
    log("verify-guard: needs a command to run, e.g. verify-guard pnpm verify:steps");
    return 2;
  }
  const record = { pid: process.pid, repo: process.cwd(), command: argv.join(" "), startedAt: new Date().toISOString() };

  const mode = lockMode(env);
  const lock = { serialized: false, reason: mode.reason, waitedMs: 0 };
  if (mode.serialize) {
    const got = await acquire(record, { lockPath, waitMs: waitBudgetMs(env), log });
    lock.serialized = got.acquired;
    lock.waitedMs = got.waitedMs;
    if (!got.acquired) lock.reason = "wait budget exceeded";
  }

  const started = Date.now();
  const samples = [];
  const sample = () => samples.push({ elapsed: (Date.now() - started) / 1000, load: loadavg() });
  sample();
  const startLoad = samples[0].load;

  const degrade = degradeDecision({ env, startLoad, cores });
  log(
    `verify-guard: starting "${record.command}" — 1-min load ${startLoad.toFixed(2)} on ${cores} cores` +
      ` (${perCore(startLoad, cores).toFixed(2)}x, ${loadVerdict(startLoad, cores)});` +
      ` ${lock.serialized ? "lock held" : `not serialized: ${lock.reason}`}.`,
  );
  if (degrade.apply) {
    log(
      `verify-guard: load is ${degrade.perCore.toFixed(2)}x cores at start — exporting ${DEGRADE_VAR}=${degrade.threads}` +
        ` (half of ${cores} cores) to reduce worker count. The run proceeds regardless of load.` +
        ` (Read by vitest <=3 threads/vmThreads pools only.)`,
    );
  } else if (degrade.reason !== "below threshold") {
    log(`verify-guard: load is ${degrade.perCore.toFixed(2)}x cores at start — not degrading: ${degrade.reason}.`);
  }

  const sampler = setInterval(sample, sampleMs);
  sampler.unref?.();

  let exitCode = 1;
  try {
    exitCode = await new Promise((resolve) => {
      const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env: childEnv(env, degrade) });
      const forward = (sig) => () => child.kill(sig);
      const onInt = forward("SIGINT");
      const onTerm = forward("SIGTERM");
      process.on("SIGINT", onInt);
      process.on("SIGTERM", onTerm);
      const done = (code) => {
        process.off("SIGINT", onInt);
        process.off("SIGTERM", onTerm);
        resolve(code);
      };
      child.on("error", (err) => {
        log(`verify-guard: could not start "${argv[0]}" — ${err.message}`);
        done(127);
      });
      child.on("close", (code, signal) => done(exitCodeFor(code, signal)));
    });
  } finally {
    clearInterval(sampler);
    if (lock.serialized) release(record, lockPath);
  }

  sample();
  const elapsedS = (Date.now() - started) / 1000;
  for (const line of annotate({ exitCode, elapsedS, stats: summarize(samples, cores), lock, degrade })) log(line);
  return exitCode;
}
