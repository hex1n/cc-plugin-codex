// Detached JSON jobs only. Foreground processes remain owned by their caller.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isProcessRunning, isProcessTreeRunning, terminateProcessTree } from "./process.mjs";
import { transitionJob } from "./state.mjs";
import { cleanupReviewEvidenceRuntime } from "./review-evidence-runtime.mjs";
import { cleanupTaskExecutionRuntime } from "./task-execution-runtime.mjs";

const STOP_GRACE_MS = 10_000;

export function workerIdentity(pid) {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 1) return null;
  const ps = spawnSync("ps", ["-p", String(pid), "-o", "pgid=", "-o", "lstart="], {
    encoding: "utf8", timeout: 2000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" }
  });
  if (ps.status !== 0 || ps.error) return null;
  const [group, ...started] = ps.stdout.trim().split(/\s+/);
  return Number(group) === pid && started.length >= 5 ? [group, ...started].join(" ") : null;
}

export async function cleanupExecutionControl(job) {
  if (job.reviewControlRoot) await cleanupReviewEvidenceRuntime({ controlRoot: job.reviewControlRoot });
  if (job.taskControlRoot) await cleanupTaskExecutionRuntime({ controlRoot: job.taskControlRoot });
}

function verifiedGone(job) {
  return process.platform !== "win32" && Number.isInteger(job.pid) && job.pid > 1 &&
    !isProcessTreeRunning(job.pid) && !isProcessRunning(job.claudePid);
}

function outcome(job, reason, now, error) {
  const end = { ...job, finishedAt: new Date(now).toISOString(), stopIntent: null };
  if (error) return { ...end, status: "failed", phase: "recovery_required", recoveryRequired: true,
    errorKind: reason === "cancel" ? "cancellation_unverified" : "process_cleanup_unverified", error };
  if (reason === "timeout") return { ...end, status: "timed_out", phase: "timed_out", errorKind: "timeout" };
  if (reason === "worker_lost") return { ...end, status: "failed", phase: "failed",
    errorKind: "worker_lost", error: "Detached worker exited before recording a terminal result" };
  return { ...end, status: "cancelled", phase: "cancelled",
    cancellationMode: reason === "reconciled" ? "reconciled_exit" : "hard_process_tree" };
}

export async function reconcileStop(job, now) {
  const at = job.stopIntent?.at ?? job.cancellationRequestedAt;
  if (now - Date.parse(at) < STOP_GRACE_MS) return job;
  const { record } = await transitionJob(job.cwd, job.id, ["running"], current => {
    if (current.stopIntent?.id !== job.stopIntent?.id ||
        current.cancellationRequestedAt !== job.cancellationRequestedAt) return current;
    const reason = current.stopIntent?.reason ?? "cancel";
    // Recovery observes only. Never send another signal from an old intent.
    if (!verifiedGone(current)) return outcome(current, reason, now, "Interrupted stop: exit unverified");
    return outcome(current, reason === "cancel" ? "reconciled" : reason, now);
  });
  if (!record.recoveryRequired && record.status !== "running") await cleanupExecutionControl(record);
  return record;
}

export async function stopDetached(job, reason, now = Date.now()) {
  if (!["cancel", "timeout", "worker_lost"].includes(reason)) throw new Error("Unknown stop reason");
  const intent = { id: randomUUID(), reason, at: new Date(now).toISOString() };
  const { record } = await transitionJob(job.cwd, job.id, ["running"], current => {
    if (current.stopIntent || current.cancellationRequestedAt || job.pid !== current.pid ||
        current.startedAt !== job.startedAt || current.workerIdentity !== job.workerIdentity) return current;
    if (reason === "timeout" && !(Date.parse(current.deadlineAt) <= now)) return current;
    if (reason === "worker_lost" && isProcessRunning(current.pid)) return current;
    return { ...current, stopIntent: intent,
      ...(reason === "cancel" && { cancellationRequestedAt: intent.at }) };
  });
  if (record.stopIntent?.id !== intent.id) return record;
  let error;
  try {
    if (!verifiedGone(record)) {
      if (!Number.isInteger(record.pid) || record.pid <= 1 || record.pid === process.pid ||
          (record.workerPid != null && record.workerPid !== record.pid)) throw new Error("Invalid detached owner");
      if (isProcessRunning(record.pid)) {
        if (!record.workerIdentity || workerIdentity(record.pid) !== record.workerIdentity) {
          throw new Error("Detached process identity unavailable or changed");
        }
      } else if (record.workerPid !== record.pid) {
        throw new Error("Cannot confirm original process group");
      }
      await terminateProcessTree(record.pid, { groupOnly: true });
      if (!verifiedGone(record)) throw new Error("Detached process exit unverified");
    }
  } catch (failure) { error = failure.message; }
  const finished = await transitionJob(job.cwd, job.id, ["running"], current =>
    current.stopIntent?.id === intent.id ? outcome(current, reason, now, error) : current);
  if (!error && !finished.record.recoveryRequired && finished.record.status !== "running") {
    await cleanupExecutionControl(finished.record);
  }
  return finished.record;
}
