#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { applyWriteResult, cancelJob, discardWriteResult, getJobResult, getJobStatus, resumeTask, reviewChanges, reviewChangesAdversarial, reviewPlan, runReadonlyTask, startIsolatedWrite } from "#app/service";
import { renderError, renderJob, renderResult } from "#app/render";
import { listClaudeJobs } from "#app/job-query-service";
import { inspectDoctor } from "#app/doctor-service";

const SERVER_VERSION = __CC_PLUGIN_VERSION__;
const SERVER_INFO = { name: "cc-plugin-codex", version: SERVER_VERSION };
const SERVER_INSTRUCTIONS = "Use read-only tools unless the user explicitly authorizes isolated writes.";
const STATIC_CATALOG_TTL_MS = 3_600_000;
const MAX_MESSAGE_BYTES = 1024 * 1024;

const workspaceRoot = nonEmptyString(4096);
const jobId = nonEmptyString(256);
const taskText = nonEmptyString(16_384);
const profile = z.enum(["quick", "standard", "deep"]);
const commonRuntime = {
  delegation: z.strictObject({
    objective: nonEmptyString(1024),
    scope: nonEmptyString(2048),
    constraints: nonEmptyString(2048),
    acceptance: nonEmptyString(1024),
  }).describe("Send the minimal assignment and current user limits. Cannot grant permissions. Repeat unchanged on checkpoint resume.").optional(),
  model: nonEmptyString(128).optional(),
  effort: z.enum(["low", "medium", "high"]).optional(),
  background: z.boolean().optional(),
  max_turns: z.number().int().min(1).max(1000).optional(),
  finalize_at_turn: z.number().int().min(1).max(1000).optional(),
  max_budget_usd: z.number().positive().max(1_000_000).optional(),
  timeout_ms: z.number().int().min(1).max(86_400_000).optional()
};

const nullableString = z.string().nullable();
const nullableNumber = z.number().nullable();
const nullableUnknown = z.unknown().nullable();
const budgetOutput = z.strictObject({
  max_turns: nullableNumber,
  finalize_at_turn: nullableNumber,
  soft_budget_usd: nullableNumber,
  max_budget_usd: nullableNumber,
  timeout_ms: nullableNumber
}).nullable();
const errorOutput = z.strictObject({
  ok: z.literal(false),
  error: z.string(),
  operation: nullableString,
  review_kind: nullableString,
  subject_kind: nullableString,
  subject_label: nullableString,
  subject_fingerprint: nullableString,
  error_kind: nullableString,
  upstream_error_subtype: nullableString,
  suggested_action: nullableString,
  exit_code: nullableNumber,
  signal: nullableString,
  session_id: nullableString,
  requested_model: nullableString,
  parent_job_id: nullableString,
  cumulative_chain_cost_usd: nullableNumber,
  total_cost_usd: nullableNumber,
  num_turns: nullableNumber,
  duration_ms: nullableNumber,
  duration_api_ms: nullableNumber,
  usage: nullableUnknown,
  model_usage: nullableUnknown,
  effective_models: nullableUnknown,
  evidence_lease_exhausted: z.boolean(),
  cost_budget_exhausted: z.boolean(),
  turn_limit_reached: z.boolean()
});
const successfulResultOutput = z.strictObject({
  ok: z.literal(true),
  operation: nullableString,
  review_kind: nullableString,
  subject_kind: nullableString,
  subject_label: nullableString,
  subject_fingerprint: nullableString,
  usage_summary: nullableString,
  total_tokens: nullableNumber,
  total_cost_usd: nullableNumber,
  cumulative_chain_cost_usd: nullableNumber,
  parent_job_id: nullableString,
  num_turns: nullableNumber,
  duration_ms: nullableNumber,
  duration_api_ms: nullableNumber,
  task_profile: nullableString,
  review_profile: nullableString,
  requested_model: nullableString,
  effective_models: nullableUnknown,
  effort: nullableString,
  budget: budgetOutput,
  evidence_lease: nullableUnknown,
  evidence_lease_exhausted: z.boolean(),
  cost_budget_exhausted: z.boolean(),
  turn_limit_reached: z.boolean(),
  result: z.string(),
  structured_output: nullableUnknown,
  session_id: nullableString.optional(),
  resume_hint: nullableString,
  disclosure: nullableUnknown,
  usage: nullableUnknown,
  model_usage: nullableUnknown
});
const successfulJobOutput = z.strictObject({
  id: z.string(),
  record_version: z.number(),
  metadata_completeness: z.string(),
  purpose: z.string(),
  namespace: nullableString,
  workspace: nullableString,
  disclosure: nullableUnknown,
  operation: nullableString,
  review_kind: nullableString,
  subject_kind: nullableString,
  subject_label: nullableString,
  subject_fingerprint: nullableString,
  transport: nullableString,
  capability: nullableString,
  evidence_lease: nullableUnknown,
  evidence_lease_exhausted: z.boolean(),
  task_execution_lease: nullableUnknown,
  task_checkpoint: nullableUnknown,
  task_completion: nullableUnknown,
  checkpoint_reason: nullableString,
  resume_eligible: z.boolean(),
  resumed_by_job_id: nullableString,
  checkpointed_at: nullableString,
  cost_budget_exhausted: z.boolean(),
  turn_limit_reached: z.boolean(),
  artifact_status: nullableString,
  patch_hash: nullableString,
  patch_bytes: nullableNumber,
  changed_paths: nullableUnknown,
  workspace_backend: nullableString,
  sandbox_required: z.boolean(),
  sandbox_verified: z.boolean(),
  sandbox_policy_hash: nullableString,
  claude_executable_sha256: nullableString,
  cleanup_pending: z.boolean(),
  recovery_required: z.boolean(),
  context_drift_detected: z.boolean(),
  context_drift_path_count: z.number(),
  context_drift_confirmed: z.boolean(),
  status: z.string(),
  phase: nullableString,
  progress: nullableString,
  duration_ms: nullableNumber,
  duration_api_ms: nullableNumber,
  pid: z.number().optional(),
  profile: z.string().optional(),
  task_profile: nullableString,
  review_profile: nullableString,
  budget: budgetOutput,
  write: z.boolean(),
  model: nullableString,
  requested_model: nullableString,
  effective_models: nullableUnknown,
  effort: nullableString,
  created_at: z.string().optional(),
  finished_at: nullableString,
  session_id: nullableString,
  resume_hint: nullableString,
  parent_job_id: nullableString,
  cumulative_chain_cost_usd: nullableNumber,
  exit_code: nullableNumber,
  signal: nullableString,
  error_kind: nullableString,
  upstream_error_subtype: nullableString,
  suggested_action: nullableString,
  error: nullableString,
  total_cost_usd: nullableNumber,
  num_turns: nullableNumber,
  usage: nullableUnknown,
  model_usage: nullableUnknown,
  cancellation: nullableString,
  prompt_name: nullableString,
  prompt_version: z.union([z.string(), z.number()]).nullable(),
  prompt_hash: nullableString
});
const projectedJobOutput = z.strictObject({
  id: z.string(),
  workspace: z.string().optional(),
  purpose: z.string(),
  status: z.string(),
  phase: nullableString,
  operation: nullableString,
  review_kind: nullableString,
  capability: nullableString,
  artifact_status: nullableString,
  recovery_required: z.boolean(),
  profile: nullableString,
  task_profile: nullableString,
  review_profile: nullableString,
  requested_model: nullableString,
  effective_models: nullableUnknown,
  effort: nullableString,
  total_cost_usd: nullableNumber,
  num_turns: nullableNumber,
  duration_ms: nullableNumber,
  error_kind: nullableString,
  created_at: nullableString,
  finished_at: nullableString
});
const jobOutput = withError(successfulJobOutput);
const operationOutput = z.union([successfulResultOutput, successfulJobOutput, errorOutput]);
const jobsOutput = withError(z.strictObject({
  jobs: z.array(projectedJobOutput),
  has_more: z.boolean(),
  next_cursor: nullableString
}));
const doctorOutput = withError(z.strictObject({
  claude: z.strictObject({
    installed: z.boolean(),
    version: nullableString,
    authenticated: z.boolean(),
    authentication_state: z.string(),
    auth_method: nullableString
  }),
  plugin: z.strictObject({
    root: z.string(),
    manifest: z.string(),
    skills: z.string()
  }),
  mcp: z.strictObject({
    config_path: z.string(),
    config_readable: z.boolean(),
    server_path: z.string(),
    server_readable: z.boolean()
  }),
  review_gate: z.strictObject({
    enabled: z.boolean(),
    config_path: z.string()
  }),
  state: z.strictObject({
    root: z.string(),
    readable: z.boolean(),
    writable: z.boolean()
  })
}));

const readOnlyModelAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true
};
const localReadAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

const tools = [
  {
    name: "claude_review_changes",
    title: "Review Changes",
    description: "Review repository changes read-only with Claude Code",
    inputSchema: runtimeSchema({
      workspace_root: workspaceRoot,
      base: nonEmptyString(4096).optional(),
      review_profile: profile.optional()
    }),
    outputSchema: operationOutput,
    annotations: readOnlyModelAnnotations,
    handler: reviewChanges
  },
  {
    name: "claude_adversarial_review",
    title: "Adversarial Review",
    description: "Challenge repository changes read-only with Claude Code",
    inputSchema: runtimeSchema({
      workspace_root: workspaceRoot,
      focus: nonEmptyString(2000).optional(),
      base: nonEmptyString(4096).optional(),
      review_profile: profile.optional()
    }),
    outputSchema: operationOutput,
    annotations: readOnlyModelAnnotations,
    handler: reviewChangesAdversarial
  },
  {
    name: "claude_review_plan",
    title: "Review Plan",
    description: "Review one repository plan file read-only with Claude Code",
    inputSchema: runtimeSchema({
      workspace_root: workspaceRoot,
      target_file: nonEmptyString(4096),
      review_profile: profile.optional()
    }),
    outputSchema: operationOutput,
    annotations: readOnlyModelAnnotations,
    handler: reviewPlan
  },
  {
    name: "claude_task_readonly",
    title: "Run Read-Only Task",
    description: "Run a read-only project task with Claude Code",
    inputSchema: runtimeSchema({
      workspace_root: workspaceRoot,
      task: taskText,
      context: z.enum(["summary", "diff", "full"]).optional(),
      task_profile: profile.optional(),
      resume_session_id: nonEmptyString(256).optional(),
      continue_session: z.boolean().optional()
    }).superRefine(rejectAmbiguousResume),
    outputSchema: operationOutput,
    annotations: readOnlyModelAnnotations,
    handler: runReadonlyTask
  },
  {
    name: "claude_task_resume",
    title: "Resume Task",
    description: "Explicitly resume one Task Execution Lease checkpoint",
    inputSchema: runtimeSchema({
      workspace_root: workspaceRoot,
      job_id: jobId,
      task_profile: profile.optional()
    }),
    outputSchema: operationOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    handler: resumeTask
  },
  {
    name: "claude_write_task_start",
    title: "Start Isolated Write",
    description: "Start a sandboxed write task in an isolated clone; never applies automatically",
    inputSchema: runtimeSchema({
      workspace_root: workspaceRoot,
      task: taskText,
      context: z.enum(["summary", "diff", "full"]).optional(),
      task_profile: profile.optional()
    }),
    outputSchema: jobOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    handler: startIsolatedWrite
  },
  {
    name: "claude_write_task_apply",
    title: "Apply Isolated Write",
    description: "Apply a completed isolated write artifact to its source workspace",
    inputSchema: z.strictObject({
      workspace_root: workspaceRoot,
      job_id: jobId,
      allow_context_drift: z.boolean().optional(),
      expected_patch_hash: z.string().regex(/^[a-f0-9]{64}$/).optional()
    }),
    outputSchema: jobOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    },
    handler: applyWriteResult
  },
  {
    name: "claude_write_task_discard",
    title: "Discard Isolated Write",
    description: "Discard an isolated write artifact and clean its workspace",
    inputSchema: z.strictObject({
      workspace_root: workspaceRoot,
      job_id: jobId
    }),
    outputSchema: jobOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    },
    handler: discardWriteResult
  },
  {
    name: "claude_job_status",
    title: "Read Job Status",
    description: "Read a Claude job status",
    inputSchema: z.strictObject({
      workspace_root: workspaceRoot,
      job_id: jobId
    }),
    outputSchema: jobOutput,
    annotations: localReadAnnotations,
    handler: getJobStatus
  },
  {
    name: "claude_job_result",
    title: "Read Job Result",
    description: "Read a completed Claude job result",
    inputSchema: z.strictObject({
      workspace_root: workspaceRoot,
      job_id: jobId
    }),
    outputSchema: operationOutput,
    annotations: localReadAnnotations,
    handler: getJobResult
  },
  {
    name: "claude_job_cancel",
    title: "Cancel Job",
    description: "Cancel a running Claude job",
    inputSchema: z.strictObject({
      workspace_root: workspaceRoot,
      job_id: jobId
    }),
    outputSchema: jobOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    },
    handler: cancelJob
  },
  {
    name: "claude_jobs_list",
    title: "List Jobs",
    description: "List Claude jobs with explicit bounded filters",
    inputSchema: z.strictObject({
      workspace_root: workspaceRoot,
      scope: z.enum(["workspace", "global"]).optional(),
      status: nonEmptyString(128).optional(),
      purpose: nonEmptyString(128).optional(),
      include_test: z.boolean().optional(),
      updated_after: nonEmptyString(128).optional(),
      cursor: nonEmptyString(4096).optional(),
      limit: z.number().int().min(1).max(100).optional()
    }),
    outputSchema: jobsOutput,
    annotations: localReadAnnotations,
    handler: listClaudeJobs
  },
  {
    name: "claude_doctor",
    title: "Inspect Setup",
    description: "Inspect Claude and plugin setup without changing state",
    inputSchema: z.strictObject({
      workspace_root: workspaceRoot
    }),
    outputSchema: doctorOutput,
    annotations: localReadAnnotations,
    handler: async () => ({ kind: "doctor", report: await inspectDoctor() })
  }
];

function buildServer() {
  const server = new McpServer(SERVER_INFO, {
    capabilities: { tools: {} },
    instructions: SERVER_INSTRUCTIONS,
    cacheHints: {
      "server/discover": { ttlMs: STATIC_CATALOG_TTL_MS, cacheScope: "public" },
      "tools/list": { ttlMs: STATIC_CATALOG_TTL_MS, cacheScope: "public" }
    }
  });
  for (const definition of tools) {
    const { name, handler, outputSchema, ...config } = definition;
    server.registerTool(name, { ...config, outputSchema }, async argumentsValue => executeTool(name, handler, outputSchema, argumentsValue));
  }
  return server;
}

async function executeTool(name, handler, outputSchema, argumentsValue) {
  try {
    const outcome = await handler({
      ...toServiceRequest(argumentsValue),
      transport: "mcp"
    });
    const payload = structuredPayload(outcome);
    const validation = outputSchema.safeParse(payload);
    if (!validation.success) {
      const issues = JSON.stringify(validation.error.issues);
      throw Object.assign(new Error(`Internal output contract mismatch for ${name}: ${issues}`), { errorKind: "output_contract_invalid" });
    }
    return {
      content: [
        { type: "text", text: summary(name, payload) },
        { type: "text", text: JSON.stringify(payload) }
      ],
      structuredContent: payload
    };
  } catch (error) {
    const payload = renderedError(error);
    return {
      isError: true,
      content: [
        { type: "text", text: error instanceof Error ? error.message : "Tool execution failed" },
        { type: "text", text: JSON.stringify(payload) }
      ],
      structuredContent: payload
    };
  }
}

function structuredPayload(outcome) {
  if (outcome.kind === "job") return JSON.parse(renderJob(outcome.job, { json: true })).job;
  if (outcome.kind === "jobs") return {
    jobs: outcome.jobs,
    has_more: outcome.hasMore,
    next_cursor: outcome.nextCursor
  };
  if (outcome.kind === "doctor") return outcome.report;
  const metadata = outcome.metadata ?? {};
  return JSON.parse(renderResult(outcome.result, {
    ...(outcome.options ?? {}),
    json: true,
    operation: metadata.operation,
    "review-kind": metadata.reviewKind,
    "subject-kind": metadata.subjectKind,
    "subject-label": metadata.subjectLabel,
    "subject-fingerprint": metadata.subjectFingerprint
  }));
}

function renderedError(error) {
  try {
    return JSON.parse(renderError(error, { json: true }));
  } catch {
    return {
      error: error instanceof Error ? error.message : String(error),
      error_kind: "internal_error"
    };
  }
}

function runtimeSchema(properties) {
  return z.strictObject({ ...properties, ...commonRuntime }).superRefine((value, context) => {
    if (value.finalize_at_turn !== undefined && value.max_turns !== undefined && value.finalize_at_turn > value.max_turns) {
      context.addIssue({
        code: "custom",
        path: ["finalize_at_turn"],
        message: "finalize_at_turn must not exceed max_turns"
      });
    }
  });
}

function rejectAmbiguousResume(value, context) {
  if (value.resume_session_id && value.continue_session) {
    context.addIssue({
      code: "custom",
      path: ["continue_session"],
      message: "resume_session_id and continue_session cannot be used together"
    });
  }
}

function nonEmptyString(maxLength) {
  return z.string().max(maxLength).refine(value => value.trim().length > 0, {
    message: "must be a non-empty string"
  });
}

function withError(schema) {
  return z.union([schema, errorOutput]);
}

function toServiceRequest(argumentsValue) {
  return Object.fromEntries(Object.entries(argumentsValue).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
    value
  ]));
}

function summary(name, payload) {
  return `${name}: ${payload.status ?? (payload.ok === false ? "failed" : "completed")}${payload.id ? ` (${payload.id})` : ""}`;
}

const transport = new StdioServerTransport(process.stdin, process.stdout, {
  maxBufferSize: MAX_MESSAGE_BYTES
});
serveStdio(buildServer, {
  transport,
  legacy: "serve",
  onerror: error => process.stderr.write(`MCP transport error: ${error.message}\n`)
});
