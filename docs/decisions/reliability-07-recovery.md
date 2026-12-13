# Reliability ADR 07: Recovery and retention

Status: target decision, pending implementation. [Architecture](../architecture.md)

Every external effect has four stages: durable intent, execution, observation,
conditional completion. A crash between stages leaves uncertainty, not a retry
instruction. Inspect the real target before acting again.

| Interrupted operation | Recovery |
| --- | --- |
| Start or resume | Locate the owned attempt; never duplicate an ambiguous launch |
| Cancel | Recheck ownership and exit after bounded grace; escalate unknown state |
| Apply | Compare all preimages and postimages; retain mixed or ambiguous evidence |
| Cleanup | Retry only owned disposable paths; count verified removals |

Keep active work, unconfirmed exits and manual recovery out of normal pruning.
Use 30 days or 100 records for ordinary history, a separate seven-day pending
artifact lifetime, and an independently disclosed checkpoint expiry policy.
Preserve referenced metadata. Delete sensitive request files after consumption
or verified abandonment. Limit log size and retention.

**Gate:** interrupt each stage, run recovery twice and check for duplicate
effects, missing artifacts, wrong history counts and orphan active states.
