---
name: claude-plan-review
description: Ask Claude Code, Sonnet, Opus, or Fable to review an existing plan document. Use only when the user explicitly requests an external-model review of a saved plan, design, proposal, or implementation plan.
---

# Claude Plan Review

Send `delegation` with `objective`, `scope`, `constraints` (including current user limits) and `acceptance`.
Send only necessary context. If the tool cannot carry or enforce a required limit, do not dispatch.
The service sets capabilities. Verify the returned evidence and gaps yourself. Keep closeout, shared memory and publication with the main agent.

Require one existing UTF-8 plan file inside the target Git repository. Do not create a durable plan merely to trigger this Skill. Invoke `claude_review_plan` with the workspace root and `target_file`. It is strictly read-only and reviews an immutable single-file snapshot; bounded Evidence Lease tools may be available only for focused repository feasibility checks. Default to the configured standard/Sonnet profile; select Opus, Fable, `claude-fable-5`, a different effort, or a deeper profile only when the user explicitly requests it. Normalize the conversational alias `fable5` to `claude-fable-5`. Never retry, resume, fall back, add budget, or route this request through `claude_task_readonly`. Report verdict, findings, coverage, subject label/fingerprint, lease/circuit-breaker state, requested/effective models, token count, cost, turns, duration, and other usage. If MCP is unavailable, report that transport failure and direct setup diagnosis to `claude-setup`; do not change transports automatically.
