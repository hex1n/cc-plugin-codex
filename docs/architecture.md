# Delegation runtime: reliability design

Status: approved direction, not shipped. Phase 0 baseline: `501f975`.
See the [acceptance contract](invariants.md) and [rollout decisions](#decisions).
The current implementation is the source of truth for existing behavior.

Codex decides whether to delegate and accept work. Claude Code executes a
bounded request. An execution that succeeds is not permission to publish or
even to apply a patch. Preserve the existing Skills and typed MCP names.

## Boundaries

```text
Skills → MCP ──┐
Admin CLI ─────┼→ use cases → pure transition + policy → decision
Session hooks ─┘      ↓                                  ↓
                 storage ports ← durable intent + expected revision
                      ↓
            supervisor / Git / Claude CLI → observed outcome → transition
```

| Layer | Responsibility | Forbidden dependency or action |
| --- | --- | --- |
| Entry points | Validate requests, route and render | Direct state or workspace mutation |
| Application | Delegate, inspect, cancel, resume, apply, discard, reconcile | Ad hoc lifecycle rules |
| Domain | Decide transitions, capabilities, budget, retention | Filesystem, process, network, clock or SQL calls |
| Adapters | Implement storage, process, Git and Claude operations | Grant permissions or decide publication |

Entry points expose different subsets. Keep admin diagnostic and recovery-only;
it cannot delegate or apply. SessionStart reconciles bounded work. SessionEnd
prunes eligible history. Neither grants write access. Stop review stays opt-in.
Do not add a daemon, cloud service, new credential store or agent framework.

## Current → target

Today `scripts/lib/service.mjs` orchestrates jobs, `state.mjs` stores JSON,
and workers, monitors and hooks share lifecycle responsibilities.
Move rules behind pure functions before changing storage. A transition takes
a snapshot, explicit time and an event and returns a new state, audit events
and effects. Persist its revision and effect intent together. Run effects
outside the transaction. Record verified outcomes conditionally. On a lost
race, reload; never rerun an uncertain effect just because a write failed.

| Object | Meaning | Lifetime |
| --- | --- | --- |
| Job | One logical request, authority and cumulative spend | Survives resume |
| Attempt | One invocation, process identity, logs and receipt | At most one active per job |
| Artifact | Frozen change manifest, patch and hashes | Independent of job history |

Job: pending → running → succeeded, failed, timed out or checkpointed.
Explicit resume takes checkpointed → pending with a new attempt. Cancellation
goes through cancelling. Unverified exit requires recovery, not success.
Artifact: preparing → ready → applying → applied. Discard or expiry only from
ready. Return to ready only with proof of no mutation; otherwise reconcile or
retain for explicit recovery. Keep legacy wire states mapped at the boundary.

## Decisions

1. [Transactional local state](decisions/reliability-01-storage.md)
2. [Job, attempt and artifact identities](decisions/reliability-02-identities.md)
3. [Conditional state transitions](decisions/reliability-03-transitions.md)
4. [Verified apply](decisions/reliability-04-apply.md)
5. [Process supervision](decisions/reliability-05-supervision.md)
6. [Capability and budget policy](decisions/reliability-06-policy.md)
7. [Recovery and retention](decisions/reliability-07-recovery.md)

## Delivery order

0. Document decisions, reproduce failures and separate local from CI evidence.
1. Fix mutual exclusion, both rename endpoints, deletion verification and
   unavailable process inspection on the existing runtime.
2. Repair interrupted cancellation, linked resumes and pending artifact retention.
3. Introduce domain identities and migrate storage only after the host and
   rollback checks in ADR 01. Preserve existing job IDs and pending results.
4. Consolidate supervision, durable apply intents and crash reconciliation.
5. Integrate SDK 2 as a transport change; test installed artifacts, not just source.
6. Require the [invariants](invariants.md), green supported CI and separately
   authorized live Codex/Claude checks before a stable release.

Keep `agent/mcp-sdk-2-upgrade` separate. At `4276d50`, `0442832` changes the
transport, packaging, admin and tests; `4276d50` records earlier decisions.
Replay against the repaired core in an integration branch, reconcile the
package scripts and both READMEs, then compare tool schemas, errors, cancellation
and status responsiveness. Do not replace core files with older branch copies.
