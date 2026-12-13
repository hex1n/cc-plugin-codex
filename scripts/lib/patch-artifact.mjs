import { createHash, randomUUID } from "node:crypto";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { jobArtifacts, readJob, transitionJob, withWorkspaceLock } from "./state.mjs";
import { runCommand } from "./process.mjs";
import { fingerprint, removeIsolatedWriteWorkspace, snapshotResultWorkspace, snapshotWorkspace, syncResultToTrustedArtifact } from "./write-workspace.mjs";

export async function finalizeWriteArtifact(job) {
  if (!job.isolatedRoot || !job.artifactRoot || !job.baselineCommit) throw new Error("Write job is missing isolated workspace metadata");
  await syncResultToTrustedArtifact({ isolatedRoot: job.isolatedRoot, artifactRoot: job.artifactRoot, baselineRecords: job.baselineRecords });
  await git(["add", "-A"], job.artifactRoot);
  const patch = (await git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--binary", job.baselineCommit], job.artifactRoot)).stdout;
  // Keep Git's compact rename patch but include both endpoints in its footprint.
  const changedPaths = nulList((await git(["diff", "--cached", "--no-renames", "--name-only", "-z", job.baselineCommit], job.artifactRoot)).stdout).sort();
  const resultRecords = await snapshotResultWorkspace(job.isolatedRoot, job.baselineRecords), patchHash = createHash("sha256").update(patch).digest("hex"), { patchPath } = jobArtifacts(job.cwd, job.id);
  await writeFile(patchPath, patch, { encoding: "utf8", mode: 0o600 });
  await chmod(patchPath, 0o600);
  const frozen = { artifactStatus: "awaiting_apply", patchHash, patchBytes: Buffer.byteLength(patch), changedPaths, resultFingerprint: fingerprint(resultRecords), resultRecords };
  return { ...frozen, manifestHash: manifest({ ...job, ...frozen }).hash };
}

function manifest(job) {
  const baseline = recordMap(job.baselineRecords), result = recordMap(job.resultRecords);
  const changed = new Set(job.changedPaths);
  // Legacy rename manifests listed only the destination.
  for (const [path, before] of baseline) {
    if (before.type !== "missing" && result.get(path)?.type === "missing") changed.add(path);
  }
  const paths = [...changed].sort();
  const hash = fingerprint([job.cwd, job.id, job.sourceRoot, job.baselineCommit,
    job.patchHash, paths, job.baselineRecords, job.resultRecords]);
  return { baseline, result, changed, paths, hash };
}

async function verifiedPatch(job, plan) {
  if (!job.write || job.sourceRoot !== job.cwd || !plan.paths.length ||
      plan.paths.some(path => !plan.result.has(path)) ||
      (job.manifestHash && job.manifestHash !== plan.hash) ||
      (job.resultFingerprint && job.resultFingerprint !== fingerprint(job.resultRecords))) {
    throw operationError("Invalid frozen change manifest", "artifact_corrupt");
  }
  const patch = await readFile(jobArtifacts(job.cwd, job.id).patchPath, "utf8");
  if (createHash("sha256").update(patch).digest("hex") !== job.patchHash) {
    throw operationError("Stored patch hash does not match job metadata", "artifact_corrupt");
  }
  return patch;
}

function preflight(job, plan, records, allowContextDrift, expectedPatchHash) {
  const now = recordMap(records);
  const overlapping = plan.paths.filter(path => !sameRecord(plan.baseline.get(path), now.get(path)));
  if (overlapping.length) throw operationError("Agent-changed paths drifted: " + overlapping.join(", "),
    "apply_blocked", { conflictPaths: overlapping });
  const drift = unionKeys(plan.baseline, now).filter(path =>
    !plan.changed.has(path) && !sameRecord(plan.baseline.get(path), now.get(path)));
  if (drift.length && (!allowContextDrift || expectedPatchHash !== job.patchHash)) {
    throw operationError("Unrelated workspace context drift requires explicit confirmation with the current patch hash",
      "context_drift_confirmation_required", { patchHash: job.patchHash, driftPathCount: drift.length });
  }
  return { contextDriftDetected: drift.length > 0, contextDriftPathCount: drift.length,
    contextDriftConfirmed: drift.length > 0 && allowContextDrift };
}

async function advance(job, changes) {
  const transition = await transitionJob(job.cwd, job.id, ["completed"], current => {
    if (current.artifactStatus !== job.artifactStatus || current.applyIntent?.id !== job.applyIntent?.id ||
        current.applyIntent?.stage !== job.applyIntent?.stage || current.patchHash !== job.patchHash ||
        current.manifestHash !== job.manifestHash || manifest(current).hash !== manifest(job).hash) {
      throw operationError("Apply operation changed", "artifact_busy");
    }
    return { ...current, ...changes };
  });
  if (!transition.changed) throw operationError("Job state changed", "artifact_busy");
  return transition.record;
}

function manual(job, reason) {
  return advance(job, { artifactStatus: "partial_apply", phase: "recovery_required",
    applyError: reason, recoveryRequired: true, cleanupPending: false });
}

async function applied(job) {
  const done = await advance(job, { artifactStatus: "applied", phase: "applied",
    appliedAt: new Date().toISOString(), applyIntent: null, cleanupPending: true });
  return cleanupWriteArtifact(done);
}

function matches(plan, snapshot, expected) {
  const actual = recordMap(snapshot);
  return plan.paths.every(path => sameRecord(expected.get(path), actual.get(path)));
}

// Called under the workspace lock. Never execute Git apply during recovery.
async function recoverLocked(job) {
  if (job.artifactStatus !== "applying") return job;
  let plan, snapshot;
  try {
    plan = manifest(job);
    if (!job.applyIntent?.id || job.applyIntent.manifestHash !== plan.hash) throw new Error("Invalid apply intent");
    await verifiedPatch(job, plan);
    snapshot = await snapshotWorkspace(job.sourceRoot);
  } catch (error) {
    return manual(job, error.message);
  }
  if (job.applyIntent.stage === "prepared" && matches(plan, snapshot, plan.baseline)) {
    return advance(job, { artifactStatus: "awaiting_apply", phase: "awaiting_apply", applyIntent: null });
  }
  if (job.applyIntent.stage === "dispatched" && matches(plan, snapshot, plan.result) &&
      !matches(plan, snapshot, plan.baseline)) return applied(job);
  return manual(job, "Interrupted apply: cannot prove a safe outcome");
}

export async function recoverWriteArtifact(job) {
  return withWorkspaceLock(job.cwd, async () => recoverLocked(await readJob(job.cwd, job.id)));
}

export async function applyWriteArtifact({ workspaceRoot, jobId, allowContextDrift = false, expectedPatchHash = null }) {
  return withWorkspaceLock(workspaceRoot, async () => {
    const job = await readJob(workspaceRoot, jobId);
    if (job.status === "completed" && job.artifactStatus === "applied") {
      if (expectedPatchHash && expectedPatchHash !== job.patchHash) {
        throw operationError("expected_patch_hash does not match the applied artifact", "patch_hash_mismatch");
      }
      return job;
    }
    if (job.status !== "completed" || job.artifactStatus !== "awaiting_apply" || job.recoveryRequired) {
      throw operationError("Write artifact is " + (job.artifactStatus ?? "unavailable"), "artifact_unavailable");
    }
    if (expectedPatchHash && expectedPatchHash !== job.patchHash) {
      throw operationError("expected_patch_hash does not match the frozen artifact", "patch_hash_mismatch");
    }
    const plan = manifest(job), patch = await verifiedPatch(job, plan);
    const initial = await snapshotWorkspace(job.sourceRoot);
    const drift = preflight(job, plan, initial, allowContextDrift, expectedPatchHash);
    const intent = { id: randomUUID(), stage: "prepared", manifestHash: plan.hash, at: new Date().toISOString() };
    const prepared = await advance(job, { artifactStatus: "applying", phase: "applying", applyIntent: intent });
    try {
      await git(["apply", "--check", "--binary", "-"], job.sourceRoot, { stdin: patch });
      const latest = await snapshotWorkspace(job.sourceRoot);
      preflight(job, plan, latest, allowContextDrift, expectedPatchHash);
      if (fingerprint(latest) !== fingerprint(initial)) {
        throw operationError("Workspace changed during preflight", "apply_blocked");
      }
    } catch (error) {
      await advance(prepared, { artifactStatus: "awaiting_apply", phase: "awaiting_apply", applyIntent: null });
      throw error;
    }
    const dispatched = await advance(prepared, { ...drift, applyIntent: { ...intent, stage: "dispatched" } });
    try {
      await git(["apply", "--binary", "-"], job.sourceRoot, { stdin: patch });
      if (!matches(plan, await snapshotWorkspace(job.sourceRoot), plan.result)) {
        throw new Error("Applied result verification failed");
      }
    } catch (error) {
      await manual(dispatched, error.message);
      throw operationError("Apply could not be verified; retained for manual recovery: " + error.message,
        "partial_apply", { cause: error.message });
    }
    return applied(dispatched);
  });
}

export async function discardWriteArtifact({ workspaceRoot, jobId }) {
  return withWorkspaceLock(workspaceRoot, async () => {
    const job = await readJob(workspaceRoot, jobId);
    if (["applying", "partial_apply"].includes(job.artifactStatus) || job.recoveryRequired) throw operationError("Write artifact is retained for recovery and cannot be discarded", "manual_recovery_required");
    const transition = await transitionJob(workspaceRoot, job.id, ["completed", "checkpointed", "failed", "cancelled", "timed_out"], current => {
      if (current.write !== true) throw operationError("Only write jobs have discardable artifacts", "artifact_unavailable");
      if (["applied", "discarded"].includes(current.artifactStatus)) return current;
      return { ...current, resumeEligible: false, artifactStatus: "discarded", phase: "discarded", discardedAt: new Date().toISOString(), cleanupPending: true };
    });
    if (!transition.changed) throw operationError(`Cannot discard a ${transition.record.status} write job`, "artifact_busy");
    return cleanupWriteArtifact(transition.record);
  });
}

export async function cleanupWriteArtifact(job) {
  const paths = [jobArtifacts(job.cwd, job.id).patchPath, job.settingsPath].filter(Boolean);
  try {
    if (job.isolatedRoot) await removeIsolatedWriteWorkspace({ isolatedRoot: job.isolatedRoot, artifactRoot: job.artifactRoot });
    await Promise.all(paths.map(path => rm(path, { force: true })));
    return (await transitionJob(job.cwd, job.id, [job.status], current => ({ ...current, cleanupPending: false, cleanupError: null, cleanedAt: new Date().toISOString() }))).record;
  } catch (error) {
    return (await transitionJob(job.cwd, job.id, [job.status], current => ({ ...current, cleanupPending: true, cleanupError: error.message }))).record;
  }
}

function recordMap(records = []) { return new Map(records.map(record => [record.path, record])); }
function sameRecord(left, right) {
  // Git lists a deleted tracked path as missing but omits a deleted untracked path.
  const present = record => record?.type === "missing" ? null : record ?? null;
  return JSON.stringify(present(left)) === JSON.stringify(present(right));
}
function unionKeys(left, right) { return [...new Set([...left.keys(), ...right.keys()])].sort(); }
function nulList(value) { return value.split("\0").filter(Boolean); }
function operationError(message, errorKind, details = {}) { return Object.assign(new Error(message), { errorKind, ...details }); }
async function git(args, cwd, { stdin } = {}) { const result = await runCommand("git", args, { cwd, stdin, env: trustedGitEnvironment() }); if (result.code !== 0) throw operationError(result.stderr.trim() || `git ${args[0]} failed`, "git_apply_failed"); return result; }

function trustedGitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "GIT_CONFIG_PARAMETERS" && !/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(name)));
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: nullDevice, GIT_CONFIG_GLOBAL: nullDevice, GIT_ATTR_NOSYSTEM: "1" };
}
