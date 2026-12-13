# Reliability ADR 06: Capability and budget policy

Status: target decision, pending implementation. [Architecture](../architecture.md)

Input flags express a request, not permission. Compute effective capability as
the intersection of host constraints, user authority, plugin policy, requested
mode and enforceable platform features. Refuse missing required capabilities.

Store an immutable decision snapshot for each attempt. Read-only review cannot
write. Isolated write may produce an artifact but cannot apply, commit or push.
Do not describe plan mode as filesystem isolation. Recheck current restrictions on
resume; never silently widen a grant. Reserve remaining job budget before launch,
account once per receipt and stop on unknown consumption until reconciled.

**Gate:** test every entry point with disallowed combinations, reduced authority
on resume, missing enforcement and concurrent attempts at the budget boundary.
