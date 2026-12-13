# Reliability ADR 01: Transactional local state

Status: target decision, pending implementation. [Architecture](../architecture.md)

Multiple local processes must coordinate a claim and its durable effect intent.
JSON rename protects one file, not a transaction across jobs and leases.

Target local SQLite with short transactions, foreign keys, WAL, busy bounds and
versioned migrations. Keep jobs, attempts, artifacts, leases, operations, events
and workspace identities in the database. Keep large immutable artifacts and
logs in owner-only files. SQLite does not serialize user edits to the worktree.

**Gate:** test Node 24 and node:sqlite through the actual plugin host on each
platform before raising the current Node floor. If unsupported, defer migration.
Benchmark contention and test interrupted migration. Quiesce old writers,
back up state, import legacy records read-only into a new store, compare IDs,
costs and patch hashes, and report unresolved records before cutover. Never
dual-write. After new writes, reconcile them before rollback; restoring only
the old backup would discard work.
