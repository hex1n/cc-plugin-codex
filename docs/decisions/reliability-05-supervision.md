# Reliability ADR 05: Process supervision

Status: target decision, pending implementation. [Architecture](../architecture.md)

An empty process list and an unavailable process listing are different facts.
A PID alone can refer to a later process. Consolidate lifecycle operations in
one supervisor used by the worker, monitor and recovery paths.

Capture a verifiable ownership identity and supported containment mechanism at
launch. Check required platform capabilities before starting a managed task.
Distinguish running, exited and unknown. Only terminate owned processes. Reject
unsupported modes or report recovery required if ownership or exit is uncertain.
Keep detached execution independent of the MCP connection; no permanent broker.

**Gate:** exercise normal exit, restricted enumeration, interrupted cancellation,
stale identity, worker loss and monitor restart. A negative lookup without
adequate visibility is not proof of exit.
