# Reliability ADR 04: Verified apply

Status: target decision, pending implementation. [Architecture](../architecture.md)

A destination-only name list misses rename sources. Git success alone cannot
prove that the resulting workspace matches the reviewed artifact.

Freeze the binary patch and a manifest bound to its hash, baseline and workspace.
Record old and new paths, modes, expected absence and content hashes. Use a
single absence representation for tracked and untracked deletions. Cover create,
modify, delete, rename, mode-only and binary changes. Reject unsupported shapes.

Acquire an exclusive workspace lease with owner identity and generation.
Never steal a live lease by age. Recheck both rename endpoints and all affected
paths; unrelated drift needs explicit confirmation bound to the artifact hash.
Persist intent, check applicability, revalidate ownership and preimages, apply
without staging, then verify postimages. A lease cannot exclude editors.
For mixed or uncertain results retain evidence; never blindly undo or replay.

**Gate:** run INV-01, INV-02 and INV-05 plus crash tests before and after Git.
Verify user edits survive and the index stays unchanged.
