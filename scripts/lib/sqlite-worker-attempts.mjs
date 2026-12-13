// Experimental storage binding only. The caller owns launch/preflight and
// supplies a prepared controller. Never take execution settings from MCP input.
import { randomUUID } from "node:crypto";
import { verifyIsolatedWriteWorkspaceForResume } from "./write-workspace.mjs";
import { lstatSync, readFileSync } from "node:fs";
import { assertTaskResumeEligible, createTaskExecutionLease } from "./task-execution-lease.mjs";

function requireAttempt(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export function bindWorkerAttempts({ db, atomic, lookup, sha, putBlob, fileDigests, jobArtifacts }) {
  requireAttempt(typeof jobArtifacts === "function", "missing_artifact_resolver");
  const encode = record => Buffer.from(JSON.stringify(record));

  async function begin({ cwd, parentId = null, budgetUsd, workspace, workspaceRoot, controlRoot, maxTurns = 4, finalizeAtTurn = 3 }) {
    const id = randomUUID(), at = new Date().toISOString();
    const lease = createTaskExecutionLease({ maxTurns, finalizeAtTurn });
    requireAttempt(typeof cwd === "string" && cwd && controlRoot, "missing_execution_context");
    const observed = parentId ? lookup(cwd, parentId) : null;
    if (observed) assertTaskResumeEligible(observed.record);
    const target = observed ? (observed.record.write ? observed.record : null) : workspace;
    // Never hold the SQLite writer lock while inspecting Git and the filesystem.
    if (target) {
      requireAttempt(workspaceRoot && target.sourceRoot === cwd, "invalid_workspace");
      const roots = await verifyIsolatedWriteWorkspaceForResume({ ...target, cwd }, { workspaceRoot });
      requireAttempt(roots.isolatedRoot === target.isolatedRoot && roots.artifactRoot === target.artifactRoot,
        "invalid_workspace");
    }
    return atomic(() => {
      const previous = parentId ? lookup(cwd, parentId) : null;
      const parent = previous?.record;
      if (parent) {
        assertTaskResumeEligible(parent);
        requireAttempt(observed.row.digest === previous.row.digest, "stale_checkpoint");
        requireAttempt(parent.workerBinding === 1 && previous.row.job_state === "checkpointed" &&
          previous.row.job_cost === parent.cumulativeChainCostUsd, "invalid_resume_owner");
        requireAttempt(!workspace && budgetUsd === undefined && parent.maxTurns === maxTurns &&
          parent.finalizeAtTurn === finalizeAtTurn, "resume_policy_change");
      }
      const jobId = previous?.row.job_id ?? id;
      const spent = parent ? parent.cumulativeChainCostUsd : 0;
      const limit = parent ? parent.chainBudgetUsd : budgetUsd;
      requireAttempt(Number.isFinite(spent) && spent >= 0 && Number.isFinite(limit) && limit > spent,
        "budget_unavailable");
      const isolated = parent ? (parent.write ? parent : null) : workspace;
      if (isolated) requireAttempt(isolated.sourceRoot === cwd && isolated.isolatedRoot &&
        isolated.artifactRoot && isolated.isolatedRoot !== cwd && isolated.baselineCommit, "invalid_workspace");
      const record = {
        id, cwd, jobId, parentJobId: parentId, workerBinding: 1, revision: 0,
        createdAt: at, startedAt: at, pid: process.pid, status: "running", phase: "executing",
        profile: "task", operation: "task", taskExecutionLeaseEnabled: true,
        taskExecutionLease: lease, taskControlRoot: controlRoot, maxTurns, finalizeAtTurn,
        resumeSessionId: parent?.sessionId ?? null, resumeEligible: false,
        chainBudgetUsd: limit, priorChainCostUsd: spent, maxBudgetUsd: limit - spent,
        write: Boolean(isolated),
        ...(isolated && { sourceRoot: cwd, isolatedRoot: isolated.isolatedRoot,
          artifactRoot: isolated.artifactRoot, baselineCommit: isolated.baselineCommit,
          baselineFingerprint: isolated.baselineFingerprint, baselineRecords: isolated.baselineRecords,
          artifactStatus: "running", sandboxVerified: false })
      };
      if (parent) {
        const linked = encode({ ...parent, status: "resumed", phase: "resumed", resumeEligible: false,
          revision: parent.revision + 1, resumedByJobId: id, resumedAt: at });
        const link = db.prepare(`UPDATE attempts SET state='resumed',payload=?,digest=?
          WHERE legacy_id=? AND state='checkpointed' AND digest=?`);
        requireAttempt(link.run(linked, sha(linked), parentId, previous.row.digest).changes === 1, "lost_claim");
        requireAttempt(db.prepare("UPDATE jobs SET state='running' WHERE id=? AND state='checkpointed'")
          .run(jobId).changes === 1, "lost_claim");
      } else {
        db.prepare("INSERT INTO jobs VALUES (?,?,'running',0)").run(jobId, cwd);
      }
      const bytes = encode(record);
      db.prepare("INSERT INTO attempts VALUES (?,?,'running',NULL,?,?,?)")
        .run(id, jobId, bytes, sha(bytes), sha("[]"));
      return record;
    });
  }

  function capture(record) {
    const paths = jobArtifacts(record.cwd, record.id);
    const files = [];
    const entries = [["stdout.log", paths.stdoutPath], ["stderr.log", paths.stderrPath],
      ["events.jsonl", paths.eventsPath]];
    if (record.artifactStatus === "awaiting_apply") {
      requireAttempt(record.write && record.status === "completed", "invalid_artifact_owner");
      entries.push(["patch", paths.patchPath]);
    }
    for (const [suffix, path] of entries) {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info && suffix !== "patch") continue;
      requireAttempt(info?.isFile(), "invalid_sidecar");
      const bytes = readFileSync(path), digest = sha(bytes);
      if (suffix === "patch") requireAttempt(record.patchHash === digest, "patch_hash_mismatch");
      putBlob({ bytes, digest });
      files.push({ producer: record.id, suffix, digest });
    }
    return files;
  }

  async function transitionJob(cwd, id, statuses, update) {
    const { record, row } = lookup(cwd, id);
    if (!statuses.includes(record.status) || record.status !== "running") return { record, changed: false };
    requireAttempt(record.workerBinding === 1 && record.pid === process.pid &&
      record.jobId === row.job_id && row.job_state === "running", "invalid_worker_owner");
    const candidate = await update(structuredClone(record));
    requireAttempt(candidate.id === id && candidate.cwd === cwd && candidate.jobId === record.jobId &&
      candidate.write === record.write && candidate.parentJobId === record.parentJobId &&
      ["running", "checkpointed", "completed", "failed"].includes(candidate.status), "invalid_worker_transition");
    const terminal = candidate.status !== "running";
    const cost = terminal ? candidate.totalCostUsd ?? null : null;
    requireAttempt(cost === null || (Number.isFinite(cost) && cost >= 0), "invalid_charge");
    const total = cost === null ? null : record.priorChainCostUsd + cost;
    const next = { ...candidate, revision: record.revision + 1,
      // This offline binding verifies Git isolation, not a live CLI sandbox.
      ...(record.write && { sandboxVerified: false }),
      ...(terminal && { totalCostUsd: cost, cumulativeChainCostUsd: total }) };
    if (next.status === "checkpointed" && (total === null || total >= record.chainBudgetUsd)) {
      next.resumeEligible = false;
      next.suggestedAction = "review_chain_budget";
    }
    const files = terminal ? capture(next) : [];
    const bytes = encode(next);
    return atomic(() => {
      const save = db.prepare(`UPDATE attempts SET state=?,cost=?,payload=?,digest=?,files_digest=?
        WHERE legacy_id=? AND state='running' AND digest=?`);
      requireAttempt(save.run(next.status, cost, bytes, sha(bytes), fileDigests(files)(id), id, row.digest)
        .changes === 1, "stale_worker_revision");
      if (terminal) {
        requireAttempt(db.prepare("UPDATE jobs SET state=?,cost=? WHERE id=? AND state='running'")
          .run(next.status, total, row.job_id).changes === 1, "lost_job");
        for (const file of files) db.prepare("INSERT INTO files VALUES (?,?,?)").run(id, file.suffix, file.digest);
        if (next.artifactStatus === "awaiting_apply") {
          db.prepare("INSERT INTO artifacts VALUES (?,?,?)").run("patch:" + id, id, next.patchHash);
        }
      }
      return { record: next, changed: true };
    });
  }

  // Only inject the invocation prepared by a trusted launcher. Identity,
  // capability, session and remaining budget come from the claimed attempt.
  function bindRequest(prepared) {
    let consumed = false;
    return async job => {
      requireAttempt(!consumed && job.pid === process.pid && job.workerBinding === 1 &&
        job.taskControlRoot === prepared.controlRoot && prepared.taskExecution &&
        prepared.executionCwd === (job.isolatedRoot ?? job.cwd) &&
        prepared.write === job.write, "invalid_worker_request");
      consumed = true;
      return {
        profile: "task", prompt: prepared.prompt, stream: true, claudeExecutable: prepared.claudeExecutable,
        taskExecution: prepared.taskExecution, taskStatePath: prepared.taskStatePath,
        settingsPath: prepared.settingsPath, settingSources: prepared.settingSources,
        write: job.write, finalizeWrite: job.write, executionCwd: prepared.executionCwd,
        resume: job.resumeSessionId, maxTurns: job.maxTurns, maxBudgetUsd: job.maxBudgetUsd
      };
    };
  }

  return { begin, bindRequest, transitionJob, readJob: async (cwd, id) => lookup(cwd, id).record };
}
