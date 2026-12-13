// Pure preflight for a quiesced legacy snapshot. Never open or modify runtime state.
// Reject the whole plan on ambiguity; do not silently drop an attempt or infer
// a checkpoint handoff from session reuse alone.
export function planLegacyImport(records) {
  const byId = new Map();
  const blockers = [];
  const block = (id, reason) => blockers.push({ id, reason });
  const allowed = new Set(["completed", "failed", "timed_out", "cancelled", "checkpointed", "resumed"]);
  for (const record of records) {
    const id = record?.id;
    if (typeof id !== "string" || !id || typeof record.cwd !== "string" || !record.cwd) {
      block(null, "invalid_identity");
      continue;
    }
    if (byId.has(id)) block(id, "duplicate_id");
    byId.set(id, record);
    if (!allowed.has(record.status)) block(id, "not_quiescent");
    if (record.recoveryRequired || record.cleanupPending || ["applying", "partial_apply"].includes(record.artifactStatus)) {
      block(id, "requires_recovery");
    }
    if (record.totalCostUsd != null && (!Number.isFinite(record.totalCostUsd) || record.totalCostUsd < 0)) {
      block(id, "invalid_cost");
    }
    if (record.artifactStatus === "awaiting_apply" && !/^[a-f0-9]{64}$/.test(record.patchHash ?? "")) {
      block(id, "missing_patch_hash");
    }
  }
  const roots = [];
  for (const record of byId.values()) {
    const { id, cwd, parentJobId, resumedByJobId } = record;
    if (parentJobId == null) roots.push(record);
    else {
      const parent = byId.get(parentJobId);
      if (!parent || parent.cwd !== cwd || parent.resumedByJobId !== id) block(id, "unconfirmed_parent");
    }
    if (resumedByJobId != null) {
      const child = byId.get(resumedByJobId);
      if (!child || child.cwd !== cwd || child.parentJobId !== id || record.status !== "resumed") {
        block(id, "unconfirmed_child");
      }
    } else if (record.status === "resumed") block(id, "missing_child");
  }
  if (blockers.length) return { blockers };
  const jobs = [], attempts = [], artifacts = [];
  for (const root of roots) {
    let current = root;
    let total = 0;
    while (current) {
      const { id, status, totalCostUsd, cumulativeChainCostUsd, resumedByJobId } = current;
      total = total == null || totalCostUsd == null ? null : total + totalCostUsd;
      if (cumulativeChainCostUsd != null && (total == null || !Number.isFinite(cumulativeChainCostUsd) ||
          Math.abs(total - cumulativeChainCostUsd) > 1e-9)) block(id, "cost_mismatch");
      attempts.push({ legacyId: id, jobId: root.id, status, cost: totalCostUsd ?? null });
      if (current.artifactStatus === "awaiting_apply") {
        if (resumedByJobId != null || status !== "completed" || !current.write) block(id, "ambiguous_artifact");
        artifacts.push({ id: "patch:" + id, producer: id, patchHash: current.patchHash });
      }
      if (resumedByJobId == null) jobs.push({ id: root.id, cwd: root.cwd, status, cost: total });
      current = byId.get(resumedByJobId);
    }
  }
  // Reciprocal one-to-one edges guarantee that cycles are unreachable from a root.
  if (attempts.length !== byId.size) block(null, "cyclic_chain");
  return blockers.length ? { blockers } : { blockers, jobs, attempts, artifacts };
}
