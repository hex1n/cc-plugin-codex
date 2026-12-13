---
name: claude-adversarial-review
description: Ask Claude Code to challenge repository changes read-only. Use when the user requests an adversarial review, counterexamples, race or security analysis, or a focused attempt to falsify a change.
---

# Claude Adversarial Review

Send `delegation` with `objective`, `scope`, `constraints` (including current user limits) and `acceptance`.
Send only necessary context. If the tool cannot carry or enforce a required limit, do not dispatch.
The service sets capabilities. Verify the returned evidence and gaps yourself. Keep closeout, shared memory and publication with the main agent.

Inspect the current permission profile first. In automatic-approval mode, invoke immediately without asking the user for pre-confirmation; when a workspace boundary is known to block required access, make the tool call with sandbox escalation so the host approval engine can decide it. In unrestricted/full-access mode, run directly. With approvals disabled, do not attempt an out-of-bound call; report that the permission profile must change. When sandbox escalation is available, request it only for Claude credentials, network access, or plugin state outside the permitted boundary.

Invoke `claude_adversarial_review` with the target Git root and optional focus. It is a dedicated read-only capability; do not route it through task or ordinary review. Use `review_profile=quick|standard|deep`; only an explicitly selected deep profile requests Opus. Forward explicitly requested base, model (including `fable` or a full ID), effort, turns, finalization turn, soft budget, timeout, and background controls. Preserve findings, coverage, skipped files, uncertainty, Evidence Lease usage, the distinct cost/turn exhaustion fields, focused follow-up recommendation, requested/effective models, session resume hint, token count, cost, turn count, and duration. For a background review, obtain final usage through `claude_job_result`. Do not let Claude write files, automatically resume, chain another model, retry, expand budget, or add a fallback model. If host policy denies repository export, explain the boundary once and retry only after a permission-profile change or host-provided authorization change. If MCP is unavailable, report that transport failure and direct setup diagnosis to `claude-setup`; do not change transports automatically.
