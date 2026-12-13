// Lifecycle regressions run in both the standard and strict suites.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
const root = await realpath(await mkdtemp(join(tmpdir(), "cc-reliability-")));
after(() => rm(root, { recursive: true, force: true }));
process.env.CLAUDE_COMPANION_STATE_ROOT = join(root, "state");
process.env.CLAUDE_COMPANION_WRITE_ROOT = join(root, "writes");
process.env.CLAUDE_COMPANION_MAX_COMPLETED_JOBS = "1";
process.env.CLAUDE_COMPANION_RETENTION_DAYS = "30";
process.env.CLAUDE_COMPANION_WRITE_ARTIFACT_TTL_MS = String(7 * 86400000);

const state = await import("../scripts/lib/state.mjs");
const { reconcileJob, reconcileWorkspaceJobs, pruneWorkspaceJobs } = await import("../scripts/lib/job-lifecycle.mjs");
const { linkTaskResumeChild } = await import("../scripts/lib/task-execution-lease.mjs");

async function fixture(name) {
  const cwd = join(root, name);
  await mkdir(cwd);
  return cwd;
}

const now = Date.parse("2026-01-01T00:00:00Z");
const old = new Date(now - 40 * 86400000).toISOString();

test("INV-06 interrupted cancellation cannot mask a missing worker indefinitely", async () => {
  const cwd = await fixture("cancel");
  const job = await state.saveJob({ id: "cancel", cwd, status: "running", pid: null,
    createdAt: old, cancellationRequestedAt: old, deadlineAt: old });
  await reconcileJob(job, { now });
  const saved = await state.readJob(cwd, job.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.errorKind, "cancellation_unverified");
  assert.equal(saved.recoveryRequired, true);
  await pruneWorkspaceJobs(cwd, { now: now + 40 * 86400000 });
  assert.equal((await state.readJob(cwd, job.id)).phase, "recovery_required");
});

test("INV-06 a finished resume chain cannot leave an active parent after pruning", async () => {
  const cwd = await fixture("resume");
  const base = { cwd, createdAt: old, finishedAt: old, profile: "task" };
  await state.saveJob(linkTaskResumeChild({ ...base, id: "parent", status: "resuming",
    resumeClaimId: "claim", resumeClaimedAt: old }, { claimId: "claim", childId: "child", now: new Date(old) }));
  await state.saveJob({ ...base, id: "child", parentJobId: "parent", status: "completed" });
  await reconcileWorkspaceJobs(cwd, { now });
  assert.equal((await state.readJob(cwd, "parent")).status, "resumed");
  assert.deepEqual(await pruneWorkspaceJobs(cwd, { now }), { pruned: 2 });
  assert.deepEqual(await state.listJobs(cwd), []);
});

test("INV-09 count-based pruning retains an unexpired pending patch", async () => {
  const cwd = await fixture("retention");
  const completed = (id, age) => {
    const time = new Date(now - age).toISOString();
    return { id, cwd, status: "completed", createdAt: time, finishedAt: time };
  };
  await state.saveJob({ ...completed("pending", 2000), write: true, artifactStatus: "awaiting_apply" });
  const { patchPath } = state.jobArtifacts(cwd, "pending");
  await writeFile(patchPath, "pending patch");
  await state.saveJob(completed("recent", 1000));
  await pruneWorkspaceJobs(cwd, { now });
  assert.deepEqual((await state.listJobs(cwd)).map(j => j.id).sort(), ["pending", "recent"]);
  assert.equal(await readFile(patchPath, "utf8"), "pending patch");
});

test("INV-06 interrupted cancellation with a confirmed absent process group converges", {
  skip: process.platform === "win32" && "POSIX process groups"
}, async () => {
  const cwd = await fixture("gone");
  const job = await state.saveJob({ id: "gone", cwd, status: "running", pid: 2147483647,
    createdAt: old, cancellationRequestedAt: old });
  const saved = await reconcileJob(job, { now });
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.cancellationMode, "reconciled_exit");
  assert.deepEqual(await reconcileJob(saved, { now }), saved);
});

test("INV-06 a stale observer cannot overwrite a newer cancellation intent", async () => {
  const cwd = await fixture("fresh");
  const stale = { id: "fresh", cwd, status: "running", pid: process.pid,
    createdAt: old, cancellationRequestedAt: old };
  await state.saveJob({ ...stale, cancellationRequestedAt: new Date(now).toISOString() });
  assert.equal((await reconcileJob(stale, { now })).status, "running");
  const recovered = await reconcileJob(await state.readJob(cwd, stale.id), { now: now + 11000 });
  assert.equal(recovered.recoveryRequired, true);
});

test("INV-06 linked parent history never discards a shared child workspace", async () => {
  const cwd = await fixture("shared");
  const isolatedRoot = await fixture("isolated");
  const marker = join(isolatedRoot, "child.txt");
  await writeFile(marker, "child");
  const shared = { cwd, createdAt: old, isolatedRoot, write: true };
  await state.saveJob({ ...shared, id: "parent", status: "resuming", resumedByJobId: "child",
    resumedAt: old, artifactStatus: "checkpointed" });
  await state.saveJob({ ...shared, id: "child", parentJobId: "parent", status: "running", pid: process.pid });
  assert.equal((await pruneWorkspaceJobs(cwd, { now })).pruned, 0);
  await state.saveJob({ ...shared, id: "child", parentJobId: "parent", status: "completed",
    finishedAt: old, artifactStatus: "awaiting_apply" });
  assert.equal((await pruneWorkspaceJobs(cwd, { now })).pruned, 1);
  assert.equal((await state.readJob(cwd, "child")).artifactStatus, "awaiting_apply");
  assert.equal(await readFile(marker, "utf8"), "child");
});

test("INV-09 protected records do not displace ordinary history or expire before TTL", async () => {
  const cwd = await fixture("ttl");
  const time = new Date(now).toISOString();
  await state.saveJob({ cwd, id: "pending", createdAt: time, finishedAt: time, status: "completed",
    write: true, artifactStatus: "awaiting_apply" });
  await state.saveJob({ cwd, id: "checkpoint", createdAt: time, status: "checkpointed", resumeEligible: true });
  await state.saveJob({ cwd, id: "history", createdAt: new Date(now - 1000).toISOString(), status: "completed" });
  assert.equal((await pruneWorkspaceJobs(cwd, { now })).pruned, 0);
  const expires = now + 7 * 86400000;
  await reconcileWorkspaceJobs(cwd, { now: expires - 1 });
  assert.equal((await state.readJob(cwd, "pending")).artifactStatus, "awaiting_apply");
  await reconcileWorkspaceJobs(cwd, { now: expires });
  assert.equal((await state.readJob(cwd, "pending")).artifactStatus, "discarded");
});

const { stopDetached, workerIdentity } = await import("../scripts/lib/process-supervisor.mjs");

test("INV-07 missing process identity prevents dispatch and leaves no request", async () => {
  const cwd = await fixture("no-identity");
  const { startClaudeJob } = await import("../scripts/lib/claude.mjs");
  const path = process.env.PATH;
  try {
    process.env.PATH = cwd;
    await assert.rejects(startClaudeJob({ cwd, profile: "task", prompt: "private fixture",
      claudeExecutable: join(cwd, "never-launch") }), /Cannot verify detached worker identity/);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  const [job] = await state.listJobs(cwd);
  assert.equal(job.status, "failed");
  await assert.rejects(readFile(state.jobArtifacts(cwd, job.id).requestPath), { code: "ENOENT" });
});

async function sleeper(t, name) {
  const cwd = await fixture(name);
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  await once(child, "spawn");
  const identity = workerIdentity(child.pid);
  assert.ok(identity);
  return { child, record: { id: name, cwd, pid: child.pid, workerPid: child.pid, workerIdentity: identity,
    status: "running", createdAt: old, startedAt: old, deadlineAt: old } };
}

test("INV-07 a mismatched birth identity cannot stop a live process", async t => {
  const { child, record } = await sleeper(t, "mismatch");
  const job = await state.saveJob({ ...record, workerIdentity: "stale" });
  const result = await stopDetached(job, "cancel");
  assert.equal(result.recoveryRequired, true);
  assert.equal(result.errorKind, "cancellation_unverified");
  assert.equal(process.kill(child.pid, 0), true);
});

test("INV-06 timeout and cancel race for one stop decision", async t => {
  const { record } = await sleeper(t, "race");
  await state.saveJob(record);
  await Promise.all([stopDetached(record, "cancel"), stopDetached(record, "timeout")]);
  const saved = await state.readJob(record.cwd, record.id);
  assert.ok(["cancelled", "timed_out"].includes(saved.status));
  assert.equal(saved.stopIntent, null);
  const late = await stopDetached(record, "timeout");
  assert.equal(late.status, saved.status);
  assert.equal(late.finishedAt, saved.finishedAt);
});

test("INV-07 interrupted timeout does not replay signals against a live worker", async t => {
  const { child, record } = await sleeper(t, "timeout-intent");
  const job = await state.saveJob({ ...record, stopIntent: { id: "prior", reason: "timeout", at: old } });
  const result = await reconcileJob(job, { now });
  assert.equal(result.errorKind, "process_cleanup_unverified");
  assert.equal(result.recoveryRequired, true);
  assert.equal(process.kill(child.pid, 0), true);
});
