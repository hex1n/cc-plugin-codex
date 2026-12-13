---
name: claude-task
description: Delegate a project task to Claude Code headlessly. Use for inspect or implementation work, but not to review or approve an existing diff, plan, design, or artifact.
---

# Claude Task

Send `delegation` with `objective`, `scope`, `constraints` (including current user limits) and `acceptance`.
Send only necessary context. If the tool cannot carry or enforce a required limit, do not dispatch.
The service sets capabilities. Verify the returned evidence and gaps yourself. Keep closeout, shared memory and publication with the main agent.
For a delegated checkpoint, resend the exact brief with `claude_task_resume`. Never substitute legacy continuation.
If the brief is lost or the limits change, report the gap. Do not restart automatically.
Legacy continuation cannot take a brief. Use it only for unrelated legacy work with no required handoff limits.

Use `claude_task_readonly` for inspection and analysis. Use `claude_write_task_start` only when the user explicitly authorizes edits; it runs in a sandboxed standalone clone and returns a job whose genuinely completed terminal phase is `awaiting_apply`, so do not claim that the source workspace changed. Invoke `claude_write_task_apply` only after a separate explicit user instruction to apply that job; otherwise use `claude_write_task_discard` when asked to discard it. Never auto-apply, auto-resume, retry, select Opus/Fable, add budget, or add a fallback model. A Task Execution Lease job may stop as `checkpointed`; report its completed work, remaining work, verification, usage, cumulative cost, and that no retry occurred. Only after the user explicitly asks to continue that exact checkpoint, invoke `claude_task_resume` once with its job ID. The same typed resume tool serves read-only and isolated-write checkpoints; a write resume must retain the original verified sandbox and still cannot be applied until completed. For legacy read-only session continuation, forward exactly one of `resume_session_id` or `continue_session`. Forward explicitly requested model (including `fable` or a full ID), effort, task profile, turns, budget, context, timeout, and background controls. Report requested/effective models, token count, cost, turn count, duration, and other usage. If MCP is unavailable, report the transport failure and direct recovery diagnosis to `claude-setup`; do not change transports automatically. Reviews or approvals of existing changes/plans are outside this Skill.
