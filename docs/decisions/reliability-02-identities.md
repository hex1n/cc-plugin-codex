# Reliability ADR 02: Job, attempt and artifact identities

Status: target decision, pending implementation. [Architecture](../architecture.md)

A checkpoint is not a new user request. Creating a second job for every retry
leaves ambiguous parent ownership and splits the budget.

Keep one logical job. Give each invocation a fresh attempt ID. Link the frozen
artifact to its producing attempt, not to a mutable latest-result pointer.
Only one attempt may be active per job. Preserve old IDs through a lookup map.
Keep artifact ownership explicit when a checkpoint reuses an isolated workspace.

**Gate:** resume twice concurrently and observe one new attempt, one charge
per receipt and no dangling active parent after history pruning. Quarantine
ambiguous legacy chains rather than guessing ownership.
