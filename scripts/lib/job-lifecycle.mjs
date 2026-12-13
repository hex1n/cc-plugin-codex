import { isProcessRunning } from "./process.mjs";
import { cleanupExecutionControl, reconcileStop, stopDetached } from "./process-supervisor.mjs";
import { deleteJob, listJobs, readJob, transitionJob, withWorkspaceLock } from "./state.mjs";
import { cleanupWriteArtifact, discardWriteArtifact, recoverWriteArtifact } from "./patch-artifact.mjs";
const DEFAULT_STARTING_TIMEOUT_MS = 60_000;
const FINISHED = new Set(["completed", "failed", "cancelled", "timed_out", "resumed"]);

async function reconcileResume(job, now) {
  const child = job.resumedByJobId
    ? await readJob(job.cwd, job.resumedByJobId).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      })
    : (await listJobs(job.cwd)).find(candidate => candidate.parentJobId === job.id);
  const linked = job.resumedByJobId ?? child?.id;
  const handedOff = linked && (!child || FINISHED.has(child.status) ||
    ["checkpointed", "resuming"].includes(child.status));
  if (linked && !handedOff && job.resumedByJobId) return job;
  const staleAfter = positiveTimeout(process.env.CLAUDE_COMPANION_STARTING_TIMEOUT_MS, DEFAULT_STARTING_TIMEOUT_MS);
  if (!linked && age(job.resumeClaimedAt, now) < staleAfter) return job;
  return (await transitionJob(job.cwd, job.id, ["resuming"], current => {
    if (current.resumeClaimId !== job.resumeClaimId || current.resumedByJobId !== job.resumedByJobId) return current;
    if (!linked) return { ...current, status: "checkpointed", phase: "checkpointed",
      resumeEligible: true, resumeClaimId: null, resumeClaimedAt: null };
    const resumedAt = current.resumedAt ?? child?.createdAt ?? current.resumeClaimedAt;
    const parent = { ...current, resumedByJobId: linked, resumedAt, resumeEligible: false };
    // Only the child owns the shared workspace, even if its history expired.
    return handedOff ? { ...parent, status: "resumed", phase: "resumed",
      finishedAt: child?.finishedAt ?? resumedAt ?? new Date(now).toISOString() } : parent;
  })).record;
}

export async function reconcileJob(job, { now = Date.now() } = {}) {
  if (job.status === "starting") {
    const staleAfter = positiveTimeout(process.env.CLAUDE_COMPANION_STARTING_TIMEOUT_MS, DEFAULT_STARTING_TIMEOUT_MS);
    if (age(job.createdAt, now) >= staleAfter) {
      const failed = (await transitionJob(job.cwd, job.id, ["starting"], current => ({ ...current, status: "failed", phase: "failed", errorKind: "starting_timeout", error: `Job remained in starting state for at least ${staleAfter}ms`, finishedAt: new Date(now).toISOString() }))).record;
      if (failed.errorKind === "starting_timeout") await cleanupExecutionControl(failed);
      return failed;
    }
    return job;
  }
  if (job.status === "resuming") return reconcileResume(job, now);
  if (job.status !== "running") return job;
  if (job.stopIntent || job.cancellationRequestedAt) return reconcileStop(job, now);
  if (Date.parse(job.deadlineAt) <= now) return stopDetached(job, "timeout", now);
  if (!isProcessRunning(job.pid)) return stopDetached(job, "worker_lost", now);
  return job;
}

export async function reconcileWorkspaceJobs(cwd, options) {
  const now = options?.now ?? Date.now(), jobs = await Promise.all((await listJobs(cwd)).map(job => reconcileJob(job, { ...options, now })));
  const ttlMs = positiveTimeout(process.env.CLAUDE_COMPANION_WRITE_ARTIFACT_TTL_MS, 7 * 86_400_000);
  return Promise.all(jobs.map(async job => {
    if (job.resumedByJobId) return job;
    if (job.write && job.artifactStatus === "applying") return recoverWriteArtifact(job);
    if (job.write && job.cleanupPending && !job.recoveryRequired) return cleanupWriteArtifact(job);
    if (job.write && !job.resumedByJobId && !job.recoveryRequired && !["applied", "discarded", "partial_apply"].includes(job.artifactStatus) && !["starting", "running", "queued", "resuming"].includes(job.status) && age(job.finishedAt ?? job.createdAt, now) >= ttlMs) return discardWriteArtifact({ workspaceRoot: cwd, jobId: job.id });
    return job;
  }));
}

export async function pruneWorkspaceJobs(cwd, { now = Date.now() } = {}) {
  return withWorkspaceLock(cwd, async () => {
    const cutoff = now - positiveTimeout(process.env.CLAUDE_COMPANION_RETENTION_DAYS, 30) * 86_400_000;
    const limit = positiveTimeout(process.env.CLAUDE_COMPANION_MAX_COMPLETED_JOBS, 100);
    const jobs = await listJobs(cwd);
    const history = [];
    for (const entry of jobs) {
      const job = entry.status === "resuming" ? await reconcileResume(entry, now) : entry;
      if (job.recoveryRequired || job.cleanupPending || job.artifactStatus === "partial_apply") continue;
      // SessionStart owns artifact TTL. History limits never discard a
      // pending workspace, and linked parents never clean their child's files.
      if (job.write && job.status !== "resumed" && !["applied", "discarded"].includes(job.artifactStatus)) continue;
      if (job.status === "checkpointed" && job.resumeEligible) continue;
      if (FINISHED.has(job.status) || job.status === "checkpointed") history.push(job);
    }
    const finished = job => Date.parse(job.finishedAt ?? job.createdAt);
    history.sort((a, b) => finished(b) - finished(a));
    const expired = history.filter((job, index) => index >= limit || finished(job) < cutoff);
    await Promise.all(expired.map(deleteJob));
    return { pruned: expired.length };
  });
}

function age(value, now) { const timestamp = Date.parse(value); return Number.isFinite(timestamp) ? now - timestamp : Infinity; }
function positiveTimeout(value, fallback) { const parsed = Number(value); return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback; }
