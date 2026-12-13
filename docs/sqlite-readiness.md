# Phase 3D: local storage readiness

Decision: **no cutover**. The plugin still uses JSON. No live entry point
imports the [snapshot adapter](../scripts/lib/sqlite-snapshot-store.mjs).
The minimum Node version and default JSON backend are unchanged.

Run `npm run check:sqlite` with a Node binary exposing
`node:sqlite`. The [probe](../test/verify-sqlite.mjs),
[migration rehearsal](../test/verify-sqlite-migration.mjs),
[port contract](../test/verify-sqlite-lifecycle.mjs) and
[Worker integration](../test/verify-sqlite-worker.mjs) use synthetic records
and private temporary directories. No test accepts a live database path.
The default check syntax-checks these opt-in files but does not execute them.

| macOS standalone runtime | SQLite | Result |
| --- | --- | --- |
| Node 22.14.0 | 3.47.2 | 22/22; experimental API warning |
| Node 24.22.3 | 3.54.1 | 22/22 |
| Node 26.0.0 | 3.53.0 | 22/22 |

The Phase 3A sample schema maps one explicitly linked resume chain to one job, preserves
legacy IDs on attempts and assigns the pending patch to its producer. Unknown
cost stays unknown. A missing reciprocal link, ambiguous ownership, unsettled
state or mismatched total blocks the whole plan. No implicit session matching.
This is an identity projection, **not** a lossless importer. It does not read
patch bytes, migrate logs, restore runtime settings or reconstruct missing data.

A separate process exits mid-transaction. Its row and schema version change
must both roll back. Eight independent writers race for one checkpoint; one
may claim it, and a unique partial index rejects a second active attempt.
This is a correctness probe, not a throughput benchmark.

## Phase 3B: snapshot rehearsal

The adapter accepts an explicit, quiescent fixture root only by convention.
There is no production command or default data path. Use disposable fixtures
only. The [planner](../scripts/lib/legacy-import-plan.mjs) rejects unresolved
chains, active attempts and records requiring manual recovery. Unknown files,
requests, locks and symlinks block import rather than being silently skipped.

- Import preserves original JSON bytes, including checkpoint receipts and
  unknown fields. Patch, stdout, stderr and event files are copied by hash.
  The database stores their index and a per-attempt manifest digest. Hashes
  detect accidental damage; they do not authenticate an untrusted store.
- Each batch commits its projections and references together. Abrupt exit
  immediately before commit leaves earlier rows readable. Immutable blobs
  may remain unreferenced; retry verifies their contents before reuse.
- Export checks integrity, foreign keys, normalized rows, hashes and the
  reconstructed legacy snapshot. Only a complete export becomes `verified`.
  An interrupted or corrupt export may leave `incomplete`; never restore it.
- The rehearsal compares every file with the frozen fixture, imports an
  additional independent batch, reopens the database and verifies that a new
  export includes both batches. It reimports that export into a fresh store.
  Earlier exports and source records stay unchanged.

Snapshot import is append-only. It does not update existing jobs, relocate absolute references, copy isolated
worktrees, or migrate external policy/settings files. A restored checkpoint
receipt is not evidence that a Claude session can actually resume.

## Phase 3C: opt-in lifecycle port and host smoke test

The [lifecycle port](../scripts/lib/lifecycle-port.mjs) exposes create, read
and transition for new single-attempt read-only jobs. The existing worker
and MCP services still use their original JSON APIs. Do not mix writers.
A lifecycle command supplies an operation ID, expected revision, previous and
next states, timestamp and optional terminal cost. The receipt lives in the
same record as the revision. Replaying the same command returns its receipt
with the current record without reapplying it. Conflicting requests fail.

JSON serializes updates under its existing job lock. SQLite uses BEGIN
IMMEDIATE and a conditional update of the attempt and job. Tests race eight
independent clients on each backend, inject failure between updates, and replay
a completed operation after export and reimport. These tests do not dispatch
real processes, apply patches or implement multi-attempt handoff.

Run `node test/verify-sqlite-host.mjs` separately with a local Codex CLI.
The [host smoke test](../test/verify-sqlite-host.mjs) supplies a process-local
MCP entry, uses the configured Node command, writes and reopens a temporary
database, then starts this checkout's server and inspects the tool inventory.
No plugin installation, persistent override or model turn is requested.
It is a real App Server launch, not a test of the installed plugin's data root.

On macOS, Codex CLI 0.177.3 outside the restricted sandbox reported Node
26.0.0, SQLite 3.53.0, a verified reopen and 13 tools. The restricted run
exited without a result. Two running desktop plugin processes independently
resolved Node 26.0.0. This does not establish Linux or Windows support.

## Phase 3D: multi-attempt Worker integration

The [JSON entry point](../scripts/claude-job-worker.mjs) and the isolated
[SQLite harness](../test/helpers/sqlite-worker.js) share the same
[Worker](../scripts/job-worker-runtime.mjs). Only tests select the
[experimental binding](../scripts/lib/sqlite-worker-attempts.mjs).
It accepts only checkpoints from its own execution model for resume.
No existing user job is imported or resumed by the tests.

The binding checks the isolated workspace before starting a Git write attempt.
It rechecks the observed checkpoint digest inside a short transaction,
marks the parent resumed and inserts a new active attempt under the original
job ID. A failed insert rolls back the claim. Each attempt has a fresh ID
and controller. The CLI receives only the unspent chain budget. This is a
soft bound: a simulated chain charging 0.4, 0.4 and 0.3 against a limit of
1 records 1.1, not 1. Unknown or exhausted spend blocks further resume.

The six Worker tests run real local processes with a fake CLI. They check
competing read/write resumes, patch ownership and export, source drift,
exhausted budget, two successive handoffs, and failed-insert recovery.
The child owns the frozen patch. No apply or publish happens. The harness
does not verify the live Claude sandbox and never marks it verified.
Scratch logs and files use a temporary root. Tests need POSIX executable
fixtures and process inspection; Windows is not covered.

Before production use, integrate live sandbox and authority checks, detached
launch/monitor recovery, interrupted claims after commit, and apply/discard
with the same storage boundary. The harness does not replace those paths.

## Remaining gates before enabling storage

1. Test the runtime resolved by the real plugin host on every supported OS.
   A standalone binary from a desktop app is not a host launch. Verify plugin
   storage allows WAL, locking, checkpoint and reopen under its own permissions.
2. Extend rehearsal to external workspace dependencies and in-place updates.
   Resolve outstanding recovery records before any migration.
   Stop on orphaned chains; do not infer links from timestamps or reused sessions.
3. Test crash recovery at cutover, contention under load and rollback with
   post-migration writes. Never run legacy and SQLite writers simultaneously.
4. Follow [ADR 01](decisions/reliability-01-storage.md) before changing the
   runtime floor or selecting a production backend. No real data was imported.
