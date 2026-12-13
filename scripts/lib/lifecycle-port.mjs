// Experimental single-attempt lifecycle port. No process or filesystem effects
// in the reducer. Storage must serialize mutate and persist the whole receipt.
import { randomUUID } from "node:crypto";

const transitions = new Map([
  ["starting", ["running", "failed"]],
  ["running", ["completed", "failed", "timed_out", "cancelling"]],
  ["cancelling", ["cancelled", "failed"]]
]);

function requireState(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

function decide(current, command) {
  const { operationId, expectedRevision, from, to, at, cost = null } = command;
  requireState(typeof operationId === "string" && operationId.length > 0 && operationId.length <= 128 &&
    Number.isSafeInteger(expectedRevision) && expectedRevision >= 0 &&
    typeof from === "string" && typeof to === "string" &&
    typeof at === "string" && Number.isFinite(Date.parse(at)), "invalid_command");
  requireState(cost === null || (!transitions.has(to) && Number.isFinite(cost) && cost >= 0), "invalid_charge");
  const events = current.lifecycleEvents ?? [];
  const event = { operationId, expectedRevision, from, to, at, cost };
  const prior = events.find(item => item.operationId === operationId);
  if (prior) {
    requireState(JSON.stringify(prior) === JSON.stringify(event), "operation_conflict");
    return { record: current, applied: false, event: prior };
  }
  requireState(current.status === from && (current.revision ?? 0) === expectedRevision, "revision_conflict");
  requireState(transitions.get(from)?.includes(to), "illegal_transition");
  const record = { ...current, status: to, phase: to === "completed" ? "done" : to,
    updatedAt: at, revision: expectedRevision + 1, lifecycleEvents: [...events, event] };
  if (to === "running") record.startedAt = at;
  if (to === "cancelling") record.cancellationRequestedAt = at;
  if (!transitions.has(to)) {
    record.finishedAt = at;
    record.totalCostUsd = cost;
    record.cumulativeChainCostUsd = cost;
  }
  return { record, applied: true, event };
}

export function createLifecyclePort({ insert, read, mutate }) {
  return {
    async create(cwd, at) {
      requireState(typeof cwd === "string" && cwd.length > 0 && typeof at === "string" &&
        Number.isFinite(Date.parse(at)), "invalid_identity");
      const record = { id: randomUUID(), cwd, profile: "task", write: false,
        createdAt: at, status: "starting", phase: "starting", revision: 0, lifecycleEvents: [] };
      await insert(record);
      return record;
    },
    async read(cwd, id) { return read(cwd, id); },
    async transition(cwd, id, command) {
      const request = { ...command };
      requireState(Object.keys(request).every(key =>
        ["operationId", "expectedRevision", "from", "to", "at", "cost"].includes(key)), "invalid_command");
      return mutate(cwd, id, current => {
        requireState(current.cwd === cwd && current.id === id && Array.isArray(current.lifecycleEvents) &&
          !current.parentJobId && !current.write, "unsupported_record");
        return decide(current, request);
      });
    }
  };
}
