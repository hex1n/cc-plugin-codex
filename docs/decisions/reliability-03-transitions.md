# Reliability ADR 03: Conditional state transitions

Status: target decision, pending implementation. [Architecture](../architecture.md)

Cancel, completion and timeout can race. Last-writer-wins JSON can erase a
valid terminal result. Route all changes through a pure transition function.

Persist the expected state and revision as a compare-and-set condition. Commit
the next revision, operation key and event together. Reject illegal transitions.
A duplicate key with the same request returns the existing operation; a changed
payload conflicts. Dispatch effects after commit. Reconcile interrupted dispatch
using observed state, not unconditional retries. Use events for diagnosis,
not as a second authoritative store.

**Gate:** permute completion, timeout, cancellation and late worker receipts.
Assert one terminal decision, no second charge and no resurrection.
