# Reliability acceptance contract

[Target architecture](architecture.md) · Phase 0 baseline: `501f975`.
These are acceptance criteria, not current guarantees. Partial means the
named check covers one path only. Gap means no end-to-end proof yet.

| ID | Required behavior | Baseline evidence and next test |
| --- | --- | --- |
| INV-01 | No source or index mutation before explicit apply | Freeze probe passes; extend to interruption and concurrent edits |
| INV-02 | At most one effective apply owner per workspace | Fails: 12-process contention detects simultaneous entry |
| INV-03 | At most one active attempt per job | Partial: [claim checks](../test/task-execution-lease.test.mjs); race two independent resume clients |
| INV-04 | Repeating an operation cannot repeat its side effect | Partial: [apply checks](../test/write-apply.test.mjs); repeat after a lost response and restart |
| INV-05 | Check both rename paths and verify all postimages, including absence | Fails: edited source moves; deleted untracked file is reported as partial |
| INV-06 | Abandoned transitions converge to terminal or explicit recovery states | Fails: stale cancel remains running; linked parent stays resuming |
| INV-07 | Never attest to unverified process-tree cleanup | Fails: unavailable POSIX process enumeration reports verified exit |
| INV-08 | Automatic cleanup never removes manual recovery evidence | Partial: [lifecycle](../test/lifecycle.test.mjs) and [SessionStart](../test/session-start.test.mjs); interrupt cleanup |
| INV-09 | Ordinary history limits cannot evict pending work before its own expiry | Fails: count pruning drops a fresh pending patch |
| INV-10 | The delivered plugin runs without source-tree dependencies | Gap: install the distribution in a clean directory and exercise worker, monitor and both MCP helpers |
| INV-11 | Delegation cannot exceed effective authority | Partial: [sandbox policy](../test/sandbox-policy.test.mjs); verify all transports and reduced authority on resume |
| INV-12 | Resume preserves cumulative budget and cannot spend the same balance twice | Partial: [linked cost checks](../test/task-execution-lease.test.mjs); test concurrent reservations and duplicate receipts |

## Phase 1 results

The table above records the original failures at the Phase 0 baseline.
On macOS with Node 26, Phase 1 passed 145 standard tests, including
all eight [Phase 1 probes](../test/reliability.test.mjs). Three lifecycle
cases still failed in the strict suite at that point.

- INV-02: publish a nonempty owner directory by rename. Reclaim only a dead
  PID's unique token, never a live lock by age. An old regular lock file or
  unknown owner blocks entry; stop legacy workers before changing versions.
- INV-05: include both rename endpoints, protect legacy destination-only
  manifests and normalize deleted tracked and untracked paths.
- INV-07: lease-backed workers check POSIX process visibility before launch.
  A failed inspection at termination is not verified cleanup. A process
  snapshot cannot guarantee containment of children created after the scan.

## Phase 2 results

On macOS with Node 26, the standard suite passed 152 tests, including all
15 strict regressions. The [seven lifecycle checks](../test/lifecycle-reliability.test.mjs)
cover INV-06 and INV-09. This is not proof of all twelve invariants or Linux parity.

- A cancellation intent has ten seconds to settle. Reconciliation checks
  the current intent under the job lock. It never signals a stale PID.
  An absent POSIX group and no live recorded Claude process allow cancellation;
  unknown exit requires manual recovery.
- A parent stays resuming during child execution. Reconciliation marks it
  resumed after handoff completes, including a checkpointed child. An expired
  linked child does not reopen the claim. Parent pruning removes only its history.
- SessionEnd counts ordinary terminal records only. Pending work, eligible
  checkpoints and recovery evidence do not consume the history quota.
  SessionStart applies the independent write TTL. Discard disables resume.

## Phase 4 recovery

The JSON backend persists a unique intent before invoking Git or stopping a
detached worker. These guarantees target process interruption, not power loss
or editors that race the last preflight check. SQLite remains experimental.

| Persisted evidence | SessionStart decision |
| --- | --- |
| Prepared, verified manifest and unchanged affected preimages | Await a fresh explicit apply |
| Dispatched, verified full postimages distinct from baseline | Mark applied and retry cleanup if needed |
| Dispatched with old or mixed images, unreadable evidence or hash mismatch | Retain patch and workspace for manual recovery |
| Applied and cleanup pending | Retry owned cleanup without reapplying |

The [apply tests](../test/reliability.test.mjs) exit a child at JSON publication
boundaries, run reconciliation twice and check the index and later edits.
The manifest digest detects accidental corruption, not a malicious writer.
Successful retries return the prior receipt, not a claim about today's files.

The [detached supervisor](../scripts/lib/process-supervisor.mjs) arbitrates
cancel, timeout and worker loss with a per-job stop intent. POSIX group and
start-time checks reduce PID reuse risk but are not kernel process handles.
An interrupted stop is observed after ten seconds; unknown exit preserves
recovery evidence. Foreground commands use their direct child handles.
[Lifecycle probes](../test/lifecycle-reliability.test.mjs) cover competing
stops, identity mismatch, missing inspection and stale timeout recovery.

## Reproduce

Run from the checkout on macOS or Linux with Node, npm and Git. Use a host
that can inspect its own child processes for the standard suite. Neither
command needs model credentials.

```sh
npm run check
npm run check:reliability
```

The strict suite uses temporary repositories,
an isolated state root and local child processes. The lock probe delays
legacy exclusive-open publication only in fixture processes and uses an independent
directory as the overlap witness. The POSIX probe hides ps for one operation
on a short-lived direct child without creating a real orphan. It tests the
claim of verification, not platform containment. The retention probe shrinks
the history cap to one without shortening artifact lifetime.

Both regression files run under the default checker. The separate command
selects just these files and exits nonzero on defects. Add Windows-native
probes before claiming parity.

## CI evidence and limits

- macOS, Node 26.0.0, local Phase 0: standard 137 passed; strict 1 passed,
  7 failed. The restricted audit also observed a process cleanup failure in
  the standard suite. This is not evidence of the Linux cause.
- [Main CI](https://github.com/hex1n/cc-plugin-codex/actions/runs/29644482061):
  Ubuntu failed, macOS passed, Windows passed syntax/metadata only.
  [Previous run](https://github.com/hex1n/cc-plugin-codex/actions/runs/29635604845)
  also failed. The archived log request returned HTTP 410. The remaining
  failure annotation only identifies exit code 1.
- Linux root cause remains open. Reproduce the standard check at the same SHA
  on Ubuntu with Node 22 per [CI](../.github/workflows/ci.yml). Capture Node,
  Git and runner versions, first failing assertion and exit status. Compare
  the failing file alone with the full run before changing platform handling.
