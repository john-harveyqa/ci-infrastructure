// Ported from Harvey's tools/verify-guard.test.ts (Harvey#1429) and ATC's
// tests/unit/scripts/verify-load-profile.test.ts (ATC#586), converted to node:test so this package
// has zero dependencies, plus the cases the shared version adds: the degrade rule, the generic escape
// hatch, the wait-budget parse, the lock steal paths against a temp file, and the bin reached through
// a symlink.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUSY_PER_CORE,
  CONTENDED_PER_CORE,
  DEFAULT_WAIT_MS,
  LOCK_PATH,
  acquire,
  annotate,
  childEnv,
  degradeDecision,
  exitCodeFor,
  formatHolder,
  isHolderStale,
  loadVerdict,
  lockMode,
  parseHolder,
  perCore,
  release,
  run,
  shouldSerialize,
  summarize,
  waitBudgetMs,
} from "../src/guard.mjs";

const BIN = fileURLToPath(new URL("../verify-guard.mjs", import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), "verify-guard-test-"));

describe("the lock lives where every repo on the host will find it", () => {
  it("is host-level, under the user's home, not inside a repo", () => {
    assert.match(LOCK_PATH, /[/\\]\.cache[/\\]harvieux-dev[/\\]verify\.lock$/);
  });
});

describe("the lock is skipped exactly where waiting would be worse than contending", () => {
  // Runner jobs execute on this same host. A CI job that waited on a lock a local run holds would
  // stall the pipeline behind a person — a worse failure than the one the lock prevents.
  it("does not serialize under CI", () => {
    for (const env of [{ CI: "true" }, { GITLAB_CI: "true" }, { GITHUB_ACTIONS: "true" }]) {
      assert.equal(shouldSerialize(env), false, JSON.stringify(env));
    }
  });

  it("honours the generic operator escape hatch", () => {
    assert.equal(shouldSerialize({ HARVIEUX_VERIFY_NO_LOCK: "1" }), false);
  });

  it("does not honour the old Harvey-branded name — one configuration surface for all repos", () => {
    assert.equal(shouldSerialize({ HARVEY_VERIFY_NO_LOCK: "1" }), true);
  });

  it("serializes an ordinary local run", () => {
    assert.equal(shouldSerialize({}), true);
    assert.equal(shouldSerialize({ TERM: "xterm" }), true);
  });

  it("names why a run was not serialized, so the annotation can say so", () => {
    assert.match(lockMode({ GITLAB_CI: "true" }).reason, /CI \(GITLAB_CI\)/);
    assert.match(lockMode({ HARVIEUX_VERIFY_NO_LOCK: "1" }).reason, /HARVIEUX_VERIFY_NO_LOCK/);
  });
});

describe("the wait stays bounded whatever the environment says", () => {
  it("defaults to 45 minutes", () => {
    assert.equal(waitBudgetMs({}), 45 * 60 * 1000);
    assert.equal(DEFAULT_WAIT_MS, 45 * 60 * 1000);
  });

  it("accepts an explicit budget, including zero", () => {
    assert.equal(waitBudgetMs({ HARVIEUX_VERIFY_WAIT_MS: "5000" }), 5000);
    assert.equal(waitBudgetMs({ HARVIEUX_VERIFY_WAIT_MS: "0" }), 0);
  });

  // Number("soon") is NaN, and `elapsed > NaN` is always false: an unparsed value would make the
  // fail-open wait wait forever.
  it("falls back to the default rather than waiting forever on garbage", () => {
    for (const bad of ["soon", "-1", "Infinity", ""]) {
      assert.equal(waitBudgetMs({ HARVIEUX_VERIFY_WAIT_MS: bad }), DEFAULT_WAIT_MS, bad);
    }
  });
});

describe("holder records survive a round trip and refuse to be guessed at", () => {
  it("round-trips the four-field schema", () => {
    const rec = { pid: 123, repo: "/r/Harvey", command: "pnpm verify:steps", startedAt: "2026-10-18T00:00:00.000Z" };
    assert.deepEqual(parseHolder(formatHolder(rec)), rec);
    assert.ok(formatHolder(rec).endsWith("\n"));
  });

  it("writes exactly the contract's fields, nothing extra", () => {
    const text = formatHolder({ pid: 1, repo: "/r", command: "c", startedAt: "t", extra: "no" });
    assert.deepEqual(Object.keys(JSON.parse(text)), ["pid", "repo", "command", "startedAt"]);
  });

  it("reads an unusable record as absent rather than inventing a holder", () => {
    for (const bad of ["", "   ", "not json", "{}", '{"pid":"nine"}', "[]", "null"]) {
      assert.equal(parseHolder(bad), null, JSON.stringify(bad));
    }
  });
});

describe("a lock never outlives its usefulness", () => {
  const live = () => true;
  const dead = () => false;
  const now = Date.parse("2026-10-18T12:00:00.000Z");
  const held = (startedAt, pid = 42) => ({ pid, repo: "/r", command: "verify", startedAt });

  it("takes over when the holder process is gone", () => {
    assert.equal(isHolderStale(held("2026-10-18T11:59:00.000Z"), now, dead), true);
  });

  it("waits while the holder is alive and recent", () => {
    assert.equal(isHolderStale(held("2026-10-18T11:59:00.000Z"), now, live), false);
  });

  it("takes over a live but abandoned hold, so a wedged run cannot block every future one", () => {
    assert.equal(isHolderStale(held("2026-10-18T10:00:00.000Z"), now, live), true); // 2h > 90m
    assert.equal(isHolderStale(held("2026-10-18T10:35:00.000Z"), now, live), false); // 85m < 90m
  });

  it("treats an absent or malformed record as stale", () => {
    assert.equal(isHolderStale(null, now, live), true);
  });

  it("does not stale a holder whose timestamp is unusable, while its process is alive", () => {
    assert.equal(isHolderStale({ pid: 42, startedAt: "not a date" }, now, live), false);
  });
});

describe("the lock file itself: take, steal, wait, release", () => {
  const record = (pid = process.pid) => ({ pid, repo: "/r/test", command: "test", startedAt: new Date().toISOString() });
  const quiet = () => {};

  it("takes a free lock immediately and writes the holder record", async () => {
    const dir = tmp();
    const lockPath = join(dir, "nested", "verify.lock");
    try {
      const got = await acquire(record(), { lockPath, log: quiet });
      assert.equal(got.acquired, true);
      assert.equal(parseHolder(readFileSync(lockPath, "utf8")).pid, process.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("steals a lock held by a dead PID, and says so", async () => {
    const dir = tmp();
    const lockPath = join(dir, "verify.lock");
    const logs = [];
    try {
      writeFileSync(lockPath, formatHolder(record(999_999)));
      const got = await acquire(record(), { lockPath, log: (m) => logs.push(m), isAlive: () => false });
      assert.equal(got.acquired, true);
      assert.match(logs.join("\n"), /taking over a stale lock \(pid 999999\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("steals an unreadable lock rather than blocking forever on it", async () => {
    const dir = tmp();
    const lockPath = join(dir, "verify.lock");
    const logs = [];
    try {
      writeFileSync(lockPath, "garbage");
      const got = await acquire(record(), { lockPath, log: (m) => logs.push(m) });
      assert.equal(got.acquired, true);
      assert.match(logs.join("\n"), /unreadable record/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits on a live holder, announces who it is, and fails open past the budget", async () => {
    const dir = tmp();
    const lockPath = join(dir, "verify.lock");
    const logs = [];
    try {
      writeFileSync(lockPath, formatHolder({ ...record(4242), repo: "/r/AoP", command: "pnpm verify" }));
      const got = await acquire(record(), {
        lockPath,
        waitMs: 30,
        pollMs: 10,
        log: (m) => logs.push(m),
        isAlive: () => true,
      });
      assert.equal(got.acquired, false);
      const out = logs.join("\n");
      assert.match(out, /waiting — \/r\/AoP is running "pnpm verify" as pid 4242/);
      assert.match(out, /HARVIEUX_VERIFY_NO_LOCK=1/);
      assert.match(out, /proceeding ANYWAY, unserialized/);
      // A fail-open wait must not have disturbed the live holder's record.
      assert.equal(parseHolder(readFileSync(lockPath, "utf8")).pid, 4242);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases only a lock it still owns", () => {
    const dir = tmp();
    const lockPath = join(dir, "verify.lock");
    try {
      writeFileSync(lockPath, formatHolder(record(4242)));
      release(record(), lockPath);
      assert.ok(existsSync(lockPath), "someone else's lock was removed");
      writeFileSync(lockPath, formatHolder(record()));
      release(record(), lockPath);
      assert.ok(!existsSync(lockPath), "own lock was left behind");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("load is reported per core, which is what makes it comparable", () => {
  it("divides by cores", () => {
    assert.equal(perCore(20, 10), 2);
    assert.ok(Math.abs(perCore(3.4, 10) - 0.34) < 1e-9);
  });

  it("degrades to the raw figure rather than dividing by zero", () => {
    assert.equal(perCore(8, 0), 8);
  });

  // The two measured Harvey incidents: load 22.80 and 29.98 on 10 cores.
  it("classifies the measured false-failure loads as contended", () => {
    assert.equal(loadVerdict(22.8, 10), "contended");
    assert.equal(loadVerdict(29.98, 10), "contended");
  });

  it("classifies an ordinary idle machine as quiet", () => {
    assert.equal(loadVerdict(3.4, 10), "quiet");
  });

  it("names the band between them", () => {
    assert.equal(loadVerdict(BUSY_PER_CORE * 10, 10), "busy");
    assert.equal(loadVerdict(CONTENDED_PER_CORE * 10 - 0.1, 10), "busy");
  });
});

describe("degrade, never refuse", () => {
  it("halves the worker count when the start load is in the contended range", () => {
    const d = degradeDecision({ env: {}, startLoad: 20, cores: 10 });
    assert.equal(d.apply, true);
    assert.equal(d.threads, 5);
  });

  it("applies exactly at the 2.0 per-core threshold and not just below it", () => {
    assert.equal(degradeDecision({ env: {}, startLoad: 20, cores: 10 }).apply, true);
    assert.equal(degradeDecision({ env: {}, startLoad: 19.99, cores: 10 }).apply, false);
  });

  it("floors odd core counts and never goes below one worker", () => {
    assert.equal(degradeDecision({ env: {}, startLoad: 30, cores: 7 }).threads, 3);
    assert.equal(degradeDecision({ env: {}, startLoad: 30, cores: 1 }).threads, 1);
  });

  it("never overrides a worker count the caller already chose", () => {
    const d = degradeDecision({ env: { VITEST_MAX_WORKERS: "8" }, startLoad: 40, cores: 10 });
    assert.equal(d.apply, false);
    assert.match(d.reason, /VITEST_MAX_WORKERS=8 already set/);
  });

  it("treats an empty VITEST_MAX_WORKERS as unset", () => {
    assert.equal(degradeDecision({ env: { VITEST_MAX_WORKERS: "" }, startLoad: 40, cores: 10 }).apply, true);
  });

  it("declines entirely when HARVIEUX_VERIFY_NO_DEGRADE is set", () => {
    const d = degradeDecision({ env: { HARVIEUX_VERIFY_NO_DEGRADE: "1" }, startLoad: 40, cores: 10 });
    assert.equal(d.apply, false);
    assert.match(d.reason, /HARVIEUX_VERIFY_NO_DEGRADE is set/);
  });

  it("exports into the child's env without mutating the caller's", () => {
    const env = { PATH: "/bin" };
    const out = childEnv(env, degradeDecision({ env, startLoad: 25, cores: 10 }));
    assert.equal(out.VITEST_MAX_WORKERS, "5");
    assert.equal(out.PATH, "/bin");
    assert.equal(env.VITEST_MAX_WORKERS, undefined);
    assert.equal(childEnv(env, degradeDecision({ env, startLoad: 1, cores: 10 })), env);
  });

  // The operator decision: this host is busy by design, so no load is high enough to refuse.
  it("still runs the command at absurd load", async () => {
    const code = await run(["node", "-e", "process.exit(process.env.VITEST_MAX_WORKERS === '5' ? 0 : 9)"], {
      env: { ...process.env, HARVIEUX_VERIFY_NO_LOCK: "1", VITEST_MAX_WORKERS: "" },
      log: () => {},
      loadavg: () => 500,
      cores: 10,
    });
    assert.equal(code, 0);
  });
});

const sample = (elapsed, load) => ({ elapsed, load });

describe("summarize", () => {
  it("reports the peak and when it happened, not just the endpoints", () => {
    // A verify that starts and ends idle but is starved in the middle is the case a reader most needs
    // to see; start and end load alone would report it as quiet.
    const stats = summarize([sample(0, 2), sample(60, 31), sample(120, 3)], 10);
    assert.equal(stats.peak, 31);
    assert.equal(stats.peakAt, 60);
    assert.ok(Math.abs(stats.peakRatio - 3.1) < 1e-9);
    assert.equal(stats.start, 2);
    assert.equal(stats.end, 3);
  });

  it("buckets the timeline so a timeout can be placed against the load at its moment", () => {
    const stats = summarize([sample(0, 1), sample(30, 4), sample(60, 20), sample(90, 25), sample(120, 2)], 10);
    assert.deepEqual(stats.buckets, [4, 25, 2]);
  });

  it("counts saturation against the core count rather than a fixed number", () => {
    const samples = [sample(0, 5), sample(10, 11), sample(20, 12), sample(30, 13)];
    assert.equal(summarize(samples, 10).overCores, 0.75);
    assert.equal(summarize(samples, 16).overCores, 0);
  });

  it("reports median and p95 over the samples", () => {
    const samples = Array.from({ length: 20 }, (_, i) => sample(i * 10, i + 1));
    const stats = summarize(samples, 10);
    assert.equal(stats.median, 11);
    assert.equal(stats.p95, 19);
  });

  it("survives a run short enough to hold a single sample", () => {
    const stats = summarize([sample(0, 7)], 10);
    assert.equal(stats.peak, 7);
    assert.equal(stats.median, 7);
    assert.equal(stats.p95, 7);
    assert.deepEqual(stats.buckets, [7]);
  });

  it("refuses zero samples rather than reporting a profile for nothing", () => {
    assert.throws(() => summarize([], 10));
  });
});

describe("exitCodeFor", () => {
  it("distinguishes an interrupted verify from one that failed on its merits", () => {
    assert.equal(exitCodeFor(null, "SIGINT"), 130);
    assert.equal(exitCodeFor(null, "SIGTERM"), 143);
    assert.equal(exitCodeFor(1, null), 1);
    assert.equal(exitCodeFor(0, null), 0);
  });

  it("fails rather than reporting success when the child reports neither", () => {
    assert.equal(exitCodeFor(null, null), 1);
  });
});

describe("every run records the load it ran under", () => {
  const stats = (peak, cores = 10) => summarize([sample(0, 1), sample(60, peak), sample(70, 1)], cores);
  const held = { serialized: true, reason: "lock requested", waitedMs: 0 };
  const below = { apply: false, perCore: 0.1, reason: "below threshold" };
  const base = { elapsedS: 70, lock: held, degrade: below };
  const text = (o) => annotate({ ...base, ...o }).join("\n");

  it("annotates a passing run too, so the number exists before it is needed", () => {
    const out = text({ exitCode: 0, stats: stats(1) });
    assert.match(out, /host: 10 cores · elapsed 70s · exit 0 · lock held/);
    assert.match(out, /1-min load: start 1\.00 · peak 1\.00 at t=0s · median 1\.00 · p95 1\.00 · end 1\.00/);
    assert.match(out, /quiet/);
  });

  it("prefixes every line so one grep pulls the whole block from a tee'd log", () => {
    for (const line of annotate({ ...base, exitCode: 1, stats: stats(30) })) {
      assert.ok(line.startsWith("verify-guard: "), line);
    }
  });

  it("carries ATC's distribution figures: multiple of cores, share above 1.00x, per-minute peaks", () => {
    const out = text({ exitCode: 1, stats: stats(28.4) });
    assert.match(out, /peak 2\.84x cores \(contended\)/);
    assert.match(out, /33% of 3 samples above 1\.00x/);
    assert.match(out, /peak load per 60s: 1\.0 28\.4/);
  });

  it("tells a reader how to triage when a run fails under contention", () => {
    const out = text({ exitCode: 1, stats: stats(23) });
    assert.match(out, /FAILED at 2\.30x cores/);
    assert.match(out, /Re-run those files isolated/);
  });

  // ATC#586: the killed child reported `expected null to be +0`. "Timeouts, not assertions" would have
  // filtered out all eleven of ATC's cases. The key is liveness/measurement-of-the-machine vs output.
  it("keys triage on LIVENESS, not on whether an assertion is attached", () => {
    const out = text({ exitCode: 1, stats: stats(30) });
    assert.match(out, /LIVENESS/);
    assert.match(out, /status: null/);
    assert.match(out, /expected null to be \+0/);
    assert.doesNotMatch(out, /a failed assertion is evidence of a defect/i);
  });

  // Harvey#1429 run 3: `expected 890 to be greater than 1000` asserted CPU progress of a child — an
  // assertion, and a load artifact.
  it("names measurements of the machine as load-sensitive too", () => {
    assert.match(text({ exitCode: 1, stats: stats(30) }), /elapsed time, CPU progress, throughput/);
  });

  // Harvey#1431: exit 1 with zero failed tests. The annotation is the only thing that classifies it.
  it("names the worker RPC timeout that fails a run with zero failed tests", () => {
    assert.match(text({ exitCode: 1, stats: stats(30) }), /Timeout calling "onTaskUpdate"/);
  });

  // It does not read the child's output, so it does not know which assertion failed. Claiming "this
  // was contention" would be the exact overreach that buries a real defect.
  it("does not claim the failure WAS contention", () => {
    const out = text({ exitCode: 1, stats: stats(30) }).toLowerCase();
    assert.doesNotMatch(out, /this failure was (caused by )?contention/);
    assert.match(out, /not a verdict/);
  });

  it("says nothing alarming when a run fails on a quiet machine", () => {
    const out = text({ exitCode: 1, stats: stats(1) });
    assert.doesNotMatch(out, /Re-run those files isolated/);
    assert.doesNotMatch(out, /was busy/);
  });

  it("notes a busy-but-not-contended failure without the triage block", () => {
    const out = text({ exitCode: 1, stats: stats(12) });
    assert.match(out, /busy but below the range/);
    assert.doesNotMatch(out, /TRIAGE/);
  });

  it("discloses when and why a run was not serialized, rather than implying it was", () => {
    const ci = text({ exitCode: 0, stats: stats(1), lock: { serialized: false, reason: "skipped under CI (GITLAB_CI)", waitedMs: 0 } });
    assert.match(ci, /NOT serialized — skipped under CI \(GITLAB_CI\)/);
    const timeout = text({ exitCode: 0, stats: stats(1), lock: { serialized: false, reason: "wait budget exceeded", waitedMs: 2_700_000 } });
    assert.match(timeout, /NOT serialized — wait budget exceeded after waiting 2700s/);
    assert.doesNotMatch(text({ exitCode: 0, stats: stats(1) }), /NOT serialized/);
  });

  it("reports a wait, so time spent blocked is visible rather than mysterious", () => {
    assert.match(text({ exitCode: 0, stats: stats(1), lock: { ...held, waitedMs: 65_000 } }), /waited 65s for it/);
  });

  it("records the degrade, or why it was declined, but stays silent below threshold", () => {
    assert.match(
      text({ exitCode: 0, stats: stats(25), degrade: { apply: true, perCore: 2.5, threads: 5 } }),
      /degraded: exported VITEST_MAX_WORKERS=5 \(start load 2\.50x cores\)/,
    );
    assert.match(
      text({ exitCode: 0, stats: stats(25), degrade: { apply: false, perCore: 2.5, reason: "VITEST_MAX_WORKERS=8 already set" } }),
      /not degraded: VITEST_MAX_WORKERS=8 already set/,
    );
    assert.doesNotMatch(text({ exitCode: 0, stats: stats(1) }), /degrad/);
  });
});

describe("the wrapper runs the real command and preserves its outcome", () => {
  const quiet = { env: { ...process.env, HARVIEUX_VERIFY_NO_LOCK: "1" }, log: () => {} };

  it("passes a success through", async () => {
    assert.equal(await run(["node", "-e", "process.exit(0)"], quiet), 0);
  });

  // The whole point is a gate. A wrapper that swallowed a non-zero exit would turn verify into a
  // no-op, which is the one failure direction that must not be possible here.
  it("passes a failure through with its exact code", async () => {
    assert.equal(await run(["node", "-e", "process.exit(7)"], quiet), 7);
  });

  it("reports a signal-killed child as 128+signum, never as success", async () => {
    assert.equal(await run(["node", "-e", "process.kill(process.pid, 'SIGTERM')"], quiet), 143);
  });

  it("reports a command that does not exist rather than reporting success", async () => {
    assert.equal(await run(["definitely-not-a-real-binary-ci2"], quiet), 127);
  });

  it("refuses an empty command instead of exiting 0", async () => {
    assert.equal(await run([], quiet), 2);
  });

  it("takes and releases the lock around a local run", async () => {
    const dir = tmp();
    const lockPath = join(dir, "verify.lock");
    try {
      const code = await run(
        ["node", "-e", `process.exit(require('fs').existsSync(${JSON.stringify(lockPath)}) ? 0 : 5)`],
        { env: { PATH: process.env.PATH }, log: () => {}, lockPath },
      );
      assert.equal(code, 0, "lock was not held while the command ran");
      assert.ok(!existsSync(lockPath), "lock was not released afterwards");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the bin", () => {
  const env = { ...process.env, HARVIEUX_VERIFY_NO_LOCK: "1" };

  it("propagates the wrapped command's exit code and prints the profile on stderr", () => {
    const r = spawnSync(process.execPath, [BIN, "sh", "-c", "exit 3"], { encoding: "utf8", env, timeout: 30_000 });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /verify-guard: ── load profile ──/);
    assert.match(r.stderr, /exit 3/);
  });

  // pnpm reaches a git dependency's bin through node_modules symlinks. A main-module check comparing
  // import.meta.url to argv[1] is false there, and the guard would exit 0 having run nothing.
  it("still runs the command when invoked through a symlink", () => {
    const dir = tmp();
    try {
      const link = join(dir, "verify-guard");
      symlinkSync(BIN, link);
      const r = spawnSync(process.execPath, [link, "sh", "-c", "exit 4"], { encoding: "utf8", env, timeout: 30_000 });
      assert.equal(r.status, 4);
      assert.match(r.stderr, /verify-guard: ── load profile ──/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to run with no command", () => {
    const r = spawnSync(process.execPath, [BIN], { encoding: "utf8", env, timeout: 30_000 });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /needs a command/);
  });
});
