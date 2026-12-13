import { FILE_MODE, FILE_CAPABILITY, fileContractHash } from "../scripts/lib/file-write.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdtemp, mkdir, readFile, realpath, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { prepareNegativePreflight } from "./helpers/negative-preflight.js";

const serverPath = resolve("mcp/server.mjs");

async function fixture({ verifiedWrite = false, filesOnly = false } = {}) {
  const claudeVersion = filesOnly ? "7.8.10" : "2.1.208";
  const root = await mkdtemp(join(tmpdir(), "mcp-server-test-")), workspace = join(root, "workspace"), state = join(root, "state"), fake = join(root, "claude"), capture = join(root, "invocation.json");
  await mkdir(workspace); await command("git", ["init", "--quiet"], workspace); await command("git", ["config", "user.email", "test@example.invalid"], workspace); await command("git", ["config", "user.name", "Test"], workspace); await writeFile(join(workspace, "base.txt"), "base\n"); await command("git", ["add", "base.txt"], workspace); await command("git", ["commit", "--quiet", "-m", "base"], workspace);
  await mkdir(join(workspace, "docs")); await writeFile(join(workspace, "docs", "plan.md"), "# Plan\n\nValidate the rollout.\n");
  await writeFile(fake, `#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
if(process.argv[2]==="--version"){console.log("${claudeVersion} (Claude Code)");process.exit(0)}
if(process.argv[2]==="auth"){console.log(JSON.stringify({loggedIn:true,authMethod:"oauth"}));process.exit(0)}
if(process.argv.includes("--restricted")) console.log(JSON.stringify({type:"system",subtype:"init",permissionMode:"acceptEdits",mcp_servers:[],tools:process.env.TEST_EXTRA_TOOL ? ["Read","Write","Bash"] : ["Read","Write"]}));
let prompt="";for await(const chunk of process.stdin)prompt+=chunk;const args=process.argv.slice(2);if(args.includes("acceptEdits"))await writeFile("agent-output.txt","isolated write\\n");await writeFile(process.env.CAPTURE_INVOCATION,JSON.stringify({args,prompt,cwd:process.cwd()}));const base={type:"result",subtype:"success",is_error:false,result:"mcp-ok",session_id:"mcp-session",usage:{input_tokens:2,output_tokens:1},modelUsage:{"claude-sonnet-test":{inputTokens:2,outputTokens:1}},total_cost_usd:0.01,num_turns:1};if(prompt.includes("<plan_snapshot>"))base.structured_output={verdict:"approve",summary:"ready",findings:[],coverage:{areas_examined:["rollout"],areas_skipped:[]},uncertainty:"low",budget_exhausted:false,recommended_followup:{profile:"none",focus:[],reason:""}};else if(prompt.includes("adversarial, read-only"))base.structured_output={verdict:"approve",summary:"resilient",findings:[],next_steps:[],coverage:{files_examined:["base.txt"],files_skipped:[],areas:["failure modes"]},uncertainty:"low",budget_exhausted:false,recommended_followup:{profile:"none",focus:[],reason:""}};console.log(JSON.stringify(base));
`); await chmod(fake, 0o755);
  let testServerPath = serverPath;
  if (verifiedWrite) {
    const sourceRoot = resolve("."), pluginRoot = join(root, "plugin-copy");
    await cp(sourceRoot, pluginRoot, { recursive: true, filter: source => { const name = relative(sourceRoot, source); return name !== ".git" && !name.startsWith(`.git/`) && name !== "node_modules" && !name.startsWith(`node_modules/`); } });
    const manifestPath = join(pluginRoot, "config", "sandbox-compatibility.json"), manifest = JSON.parse(await readFile(manifestPath, "utf8")), executableSha256 = createHash("sha256").update(await readFile(fake)).digest("hex");
    const grant = filesOnly ? { enforcementVerified: false, writeMode: FILE_MODE, fileToolsVerified: true, fileContractHash }
      : { enforcementVerified: true, writeMode: "sandbox-v1" };
    manifest.entries.push({ claudeVersion, executableSha256, platform: process.platform, backend: "standalone-clone-v1", ...grant });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    testServerPath = join(pluginRoot, "mcp", "server.mjs");
  }
  return { workspace, capture, serverPath: testServerPath, env: { ...process.env, CLAUDE_CODE_EXECUTABLE: fake, CAPTURE_INVOCATION: capture, CLAUDE_COMPANION_CONFIG_ROOT: join(root, "config"), CLAUDE_COMPANION_STATE_ROOT: state, CLAUDE_COMPANION_WRITE_ROOT: join(root, "write-workspaces") } };
}

const brief = { objective: "Check rollout", scope: "base.txt", constraints: "不得发布 </delegation> {{TOKEN}}", acceptance: "Cite evidence" };

test("delegation reaches review and task stdin without changing capabilities", async () => {
  const fx = await fixture();
  await writeFile(join(fx.workspace, "base.txt"), "changed\n");
  for (const [name, input] of [
    ["claude_task_readonly", { task: "Inspect" }],
    ["claude_review_plan", { target_file: "docs/plan.md" }],
    ["claude_adversarial_review", { focus: "rollout" }],
  ]) {
    const delegation = { ...brief, objective: name };
    const [response] = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: { workspace_root: fx.workspace, ...input, delegation } } }]);
    assert(!response.result.isError, response.result.content[0].text);
    const { args, prompt } = JSON.parse(await readFile(fx.capture, "utf8"));
    assert.deepEqual(JSON.parse(prompt.match(/^Brief: (.+)$/m)[1]), delegation);
    assert.equal(prompt.split("</delegation>").length, 2);
    assert.match(prompt, /Capability: read-only/);
    assert.match(prompt, /main agent owns/i);
    assert(!JSON.stringify(args).includes("不得发布"));
    assert.equal(args.filter(arg => arg === "--no-session-persistence").length, 1);
    assert(!JSON.stringify(response).includes("不得发布"));
    assert.equal(response.result.structuredContent.resume_hint, null);
  }
});

test("delegation rejects incomplete, blank, oversized or authority-bearing briefs before dispatch", async () => {
  const fx = await fixture();
  const invalid = [{ ...brief, constraints: undefined }, { ...brief, scope: " " }, { ...brief, acceptance: "x".repeat(1025) },
    { ...brief, capability: "write" }, { ...brief, ownership: "publish" }];
  const responses = await mcp(fx.env, invalid.map((delegation, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call",
    params: { name: "claude_task_readonly", arguments: { workspace_root: fx.workspace, task: "inspect", delegation } } })));
  assert.equal(responses.length, invalid.length);
  for (const response of responses) assert.equal(response.result.isError, true);
  await assert.rejects(readFile(fx.capture), error => error.code === "ENOENT");
});

test("typed MCP lists tools and runs a read-only task through the shared service", async () => {
  const fx = await fixture();
  const responses = await mcp(fx.env, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "claude_task_readonly", arguments: { workspace_root: fx.workspace, task: "inspect the project", model: "fable", effort: "high" } } }
  ]);
  assert.equal(responses.find(value => value.id === 1).result.serverInfo.name, "cc-plugin-codex");
  const listedTools = responses.find(value => value.id === 2).result.tools;
  const names = listedTools.map(tool => tool.name);
  const expected = ["claude_review_changes", "claude_adversarial_review", "claude_review_plan", "claude_task_readonly", "claude_task_resume", "claude_write_task_start", "claude_write_task_apply", "claude_write_task_discard", "claude_job_status", "claude_job_result", "claude_job_cancel", "claude_jobs_list", "claude_doctor"];
  assert.deepEqual(names, expected);
  const reviewSchema = listedTools.find(tool => tool.name === "claude_review_changes").outputSchema;
  const reviewResult = reviewSchema.anyOf.find(schema => schema.properties?.result);
  const reviewJob = reviewSchema.anyOf.find(schema => schema.properties?.id);
  assert(reviewResult.required.includes("result")); assert.equal(reviewResult.additionalProperties, false);
  assert(reviewJob.required.includes("status")); assert.equal(reviewJob.additionalProperties, false);
  const jobsSchema = listedTools.find(tool => tool.name === "claude_jobs_list").outputSchema.anyOf.find(schema => schema.properties?.jobs);
  assert.deepEqual(jobsSchema.required, ["jobs", "has_more", "next_cursor"]); assert.equal(jobsSchema.additionalProperties, false);
  const doctorSchema = listedTools.find(tool => tool.name === "claude_doctor").outputSchema.anyOf.find(schema => schema.properties?.claude);
  assert(doctorSchema.required.includes("state")); assert.equal(doctorSchema.additionalProperties, false);
  const called = responses.find(value => value.id === 3).result;
  assert.equal(called.structuredContent.result, "mcp-ok");
  assert.equal(called.structuredContent.requested_model, "fable");
  assert.deepEqual(called.structuredContent.effective_models, ["claude-sonnet-test"]);
  const invocation = JSON.parse(await readFile(fx.capture, "utf8"));
  assert.equal(invocation.cwd, await realpath(fx.workspace));
  assert.match(invocation.prompt, /inspect the project/);
  assert(invocation.args.includes("plan"));
  assert(!invocation.args.includes("acceptEdits"));
  assert(!invocation.args.includes("--"));
});

test("MCP 2026 discovery, listing, and calls use stateless request metadata", async () => {
  const fx = await fixture(), meta = modernMeta();
  const responses = await mcp(fx.env, [
    { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "claude_doctor", arguments: { workspace_root: fx.workspace }, _meta: meta } }
  ]);
  const discovered = responses.find(value => value.id === 1).result;
  assert.equal(discovered.resultType, "complete");
  assert.deepEqual(discovered.supportedVersions, ["2026-07-28"]);
  assert.deepEqual(discovered.capabilities, { tools: { listChanged: true } });
  assert.equal(discovered.cacheScope, "public");
  assert(discovered.ttlMs > 0);
  assert.equal(discovered._meta["io.modelcontextprotocol/serverInfo"].name, "cc-plugin-codex");

  const listed = responses.find(value => value.id === 2).result;
  assert.equal(listed.resultType, "complete");
  assert.equal(listed.tools.length, 13);
  assert.equal(listed.tools[0].title, "Review Changes");
  assert.equal(listed.tools[0].annotations.readOnlyHint, true);
  assert(listed.tools[0].outputSchema);
  assert.equal(listed.cacheScope, "public");
  assert(listed.ttlMs > 0);
  assert.equal(listed._meta["io.modelcontextprotocol/serverInfo"].name, "cc-plugin-codex");

  const called = responses.find(value => value.id === 3).result;
  assert.equal(called.resultType, "complete");
  assert.equal(called.structuredContent.claude.installed, true);
  assert.deepEqual(JSON.parse(called.content[1].text), called.structuredContent);
  assert.equal(called._meta["io.modelcontextprotocol/serverInfo"].name, "cc-plugin-codex");
});

test("MCP 2026 rejects unsupported per-request protocol versions", async () => {
  const fx = await fixture(), responses = await mcp(fx.env, [
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: modernMeta("2099-01-01") } }
  ]);
  assert.equal(responses[0].error.code, -32022);
  assert.equal(responses[0].error.data.requested, "2099-01-01");
  assert.deepEqual(responses[0].error.data.supported, ["2026-07-28"]);
});

test("legacy MCP negotiation selects supported compatibility versions", async () => {
  const fx = await fixture(), latest = await mcp(fx.env, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } }
  ]);
  assert.equal(latest[0].result.protocolVersion, "2025-11-25");
  const older = await mcp(fx.env, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }
  ]);
  assert.equal(older[0].result.protocolVersion, "2025-06-18");
});

test("legacy session selectors never accept a new delegation", async () => {
  const fx = await fixture();
  for (const selector of [{ resume_session_id: "unverified" }, { continue_session: true }]) {
    const [response] = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "claude_task_readonly", arguments: { workspace_root: fx.workspace, task: "continue", delegation: brief, ...selector } } }]);
    assert.equal(response.result.structuredContent.error_kind, "delegation_mismatch");
  }
  await assert.rejects(readFile(fx.capture), error => error.code === "ENOENT");
});

test("typed read-only tasks preserve explicit resume semantics", async () => {
  const resumed = await fixture(), response = await mcp(resumed.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_task_readonly", arguments: { workspace_root: resumed.workspace, task: "continue investigation", resume_session_id: "session-123" } } }]);
  assert.equal(response[0].error, undefined, JSON.stringify(response[0].error));
  const invocation = JSON.parse(await readFile(resumed.capture, "utf8"));
  assert.equal(invocation.args[invocation.args.indexOf("--resume") + 1], "session-123");
  assert(!invocation.args.includes("--no-session-persistence"));

  const invalid = await fixture(), rejected = await mcp(invalid.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_task_readonly", arguments: { workspace_root: invalid.workspace, task: "ambiguous", resume_session_id: "session-123", continue_session: true } } }]);
  assert.equal(rejected[0].result.isError, true);
  assert.match(rejected[0].result.content[0].text, /resume.*continue|continue.*resume/i);
  await assert.rejects(() => readFile(invalid.capture, "utf8"), error => error.code === "ENOENT");
});

test("typed doctor reports setup without invoking a model or mutating state", async () => {
  const fx = await fixture(), responses = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_doctor", arguments: { workspace_root: fx.workspace } } }]);
  const doctor = responses[0].result.structuredContent;
  assert.equal(doctor.claude.installed, true);
  assert.equal(doctor.claude.authentication_state, "authenticated");
  assert.equal(doctor.review_gate.enabled, false);
  assert.equal(doctor.mcp.server_readable, true);
  await assert.rejects(() => readFile(fx.capture, "utf8"), error => error.code === "ENOENT");
});

test("typed plan review uses the review capability and reports immutable subject metadata", async () => {
  const fx = await fixture(), responses = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_review_plan", arguments: { workspace_root: fx.workspace, target_file: "docs/plan.md", model: "claude-fable-5", effort: "high" } } }]);
  const payload = responses[0].result.structuredContent;
  assert.equal(payload.review_kind, "plan"); assert.equal(payload.subject_kind, "file"); assert.equal(payload.subject_label, "docs/plan.md"); assert.match(payload.subject_fingerprint, /^[a-f0-9]{64}$/); assert.equal(payload.requested_model, "claude-fable-5");
  const invocation = JSON.parse(await readFile(fx.capture, "utf8"));
  assert(invocation.args.includes("plan")); assert(!invocation.args.includes("acceptEdits")); assert.match(invocation.prompt, /Validate the rollout/); assert.match(invocation.prompt, /Snapshot SHA-256/);
});

test("typed adversarial review is a dedicated read-only MCP capability", async () => {
  const fx = await fixture();
  await writeFile(join(fx.workspace, "base.txt"), "changed\n");
  const responses = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_adversarial_review", arguments: { workspace_root: fx.workspace, focus: "crash recovery", model: "fable", effort: "high" } } }]);
  const payload = responses[0].result.structuredContent;
  assert.equal(payload.review_kind, "adversarial");
  assert.equal(payload.subject_kind, "changes");
  assert.equal(payload.requested_model, "fable");
  const invocation = JSON.parse(await readFile(fx.capture, "utf8"));
  assert(invocation.args.includes("plan"));
  assert(!invocation.args.includes("acceptEdits"));
  assert.match(invocation.prompt, /User focus: crash recovery/);
});

test("background plan review persists subject metadata without plan content", async () => {
  const fx = await fixture(), started = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_review_plan", arguments: { workspace_root: fx.workspace, target_file: "docs/plan.md", background: true } } }]);
  assert.equal(started[0].result.isError, undefined, JSON.stringify(started[0]));
  assert(started[0].result.structuredContent, JSON.stringify(started[0]));
  const id = started[0].result.structuredContent.id;
  let status; const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) { const response = (await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_job_status", arguments: { workspace_root: fx.workspace, job_id: id } } }]))[0]; assert(response.result.structuredContent, JSON.stringify(response)); status = response.result.structuredContent; if (status.status === "completed") break; await new Promise(resolveWait => setTimeout(resolveWait, 40)); }
  assert.equal(status.review_kind, "plan"); assert.equal(status.subject_label, "docs/plan.md");
  const result = (await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_job_result", arguments: { workspace_root: fx.workspace, job_id: id } } }]))[0].result.structuredContent;
  assert.equal(result.review_kind, "plan"); assert.equal(result.subject_label, "docs/plan.md");
  const [directory] = await readdir(fx.env.CLAUDE_COMPANION_STATE_ROOT), record = await readFile(join(fx.env.CLAUDE_COMPANION_STATE_ROOT, directory, `${id}.json`), "utf8");
  assert.doesNotMatch(record, /Validate the rollout/);
});

test("background failures preserve plan subject and usage metadata through MCP", async () => {
  const fx = await fixture(), cwd = await realpath(fx.workspace), id = "failed-plan", directory = join(fx.env.CLAUDE_COMPANION_STATE_ROOT, createHash("sha256").update(cwd).digest("hex").slice(0, 16));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${id}.json`), `${JSON.stringify({ recordVersion: 3, id, cwd, profile: "review", reviewProfile: "quick", purpose: "user", operation: "review", reviewKind: "plan", subjectKind: "file", subjectLabel: "docs/plan.md", subjectFingerprint: "a".repeat(64), transport: "mcp", capability: "read-only", status: "failed", phase: "failed", error: "budget exhausted", errorKind: "max_budget", requestedModel: "sonnet", effectiveModels: ["claude-sonnet-test"], usage: { input_tokens: 12, output_tokens: 3 }, modelUsage: { "claude-sonnet-test": { inputTokens: 12, outputTokens: 3 } }, totalCostUsd: 0.02, numTurns: 2, durationMs: 50, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() })}\n`);
  const response = (await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_job_result", arguments: { workspace_root: fx.workspace, job_id: id } } }]))[0];
  assert.equal(response.result.isError, true);
  const failure = response.result.structuredContent;
  assert.equal(failure.review_kind, "plan"); assert.equal(failure.subject_label, "docs/plan.md"); assert.equal(failure.requested_model, "sonnet"); assert.deepEqual(failure.effective_models, ["claude-sonnet-test"]); assert.equal(failure.total_cost_usd, 0.02); assert.equal(failure.usage.output_tokens, 3);
});

test("MCP write rejects an unverified executable before workspace creation", async t => {
  const fx = await fixture();
  await prepareNegativePreflight(t, dirname(fx.capture), fx.env);
  const responses = await mcp(fx.env, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "claude_write_task_start", arguments: { workspace_root: fx.workspace, task: "create agent-output.txt" } } }
  ]);
  const failure = responses.find(value => value.id === 2).result;
  assert.equal(failure.isError, true); assert.equal(failure.structuredContent.error_kind, "write_capability_unavailable"); assert.match(failure.content[0].text, /identity/i);
  await assert.rejects(() => stat(join(fx.workspace, "agent-output.txt")), error => error.code === "ENOENT");
  await assert.rejects(() => stat(fx.env.CLAUDE_COMPANION_WRITE_ROOT), error => error.code === "ENOENT");
});

test("verified temporary plugin copy completes public MCP write discard and apply", { skip: process.platform !== "darwin" }, async () => {
  const fx = await fixture({ verifiedWrite: true });
  async function start(task) { const response = (await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_write_task_start", arguments: { workspace_root: fx.workspace, task } } }], fx.serverPath))[0]; assert.equal(response.result.isError, undefined, JSON.stringify(response)); assert(response.result.structuredContent, JSON.stringify(response)); return response.result.structuredContent; }
  async function wait(id) { let job; const deadline = Date.now() + 10_000; while (Date.now() < deadline) { const response = (await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_job_status", arguments: { workspace_root: fx.workspace, job_id: id } } }], fx.serverPath))[0]; assert(response.result.structuredContent, JSON.stringify(response)); job = response.result.structuredContent; if (job.status === "completed") return job; await new Promise(resolveWait => setTimeout(resolveWait, 40)); } throw new Error(`Timed out waiting for ${id}: ${job?.status}`); }
  const discardedStart = await start("create then discard"), discarded = await wait(discardedStart.id);
  assert.equal(discarded.artifact_status, "awaiting_apply"); assert.equal(discarded.sandbox_verified, true);
  const discardResult = (await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_write_task_discard", arguments: { workspace_root: fx.workspace, job_id: discarded.id } } }], fx.serverPath))[0].result.structuredContent;
  assert.equal(discardResult.artifact_status, "discarded"); await assert.rejects(() => stat(join(fx.workspace, "agent-output.txt")), error => error.code === "ENOENT");
  const appliedStart = await start("create then apply"), appliedReady = await wait(appliedStart.id);
  const applyResult = (await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_write_task_apply", arguments: { workspace_root: fx.workspace, job_id: appliedReady.id } } }], fx.serverPath))[0].result.structuredContent;
  assert.equal(applyResult.artifact_status, "applied"); assert.equal(await readFile(join(fx.workspace, "agent-output.txt"), "utf8"), "isolated write\n");
});

test("a newly registered file-only build cannot run as a legacy write worker", { skip: process.platform !== "darwin" }, async () => {
  const fx = await fixture({ verifiedWrite: true, filesOnly: true });
  const { runWorker } = await import(join(dirname(fx.serverPath), "../scripts/job-worker-runtime.mjs"));
  const executable = await realpath(fx.env.CLAUDE_CODE_EXECUTABLE);
  let job = { status: "running", pid: process.pid, cwd: fx.workspace,
    write: true, capability: "isolated-write", sandboxRequired: true, claudeVersion: "7.8.10",
    claudeExecutableSha256: createHash("sha256").update(await readFile(executable)).digest("hex"),
    workspaceBackend: "standalone-clone-v1", isolatedRoot: fx.workspace, settingsPath: join(fx.workspace, "settings.json") };
  const request = { write: true, finalizeWrite: true, executionCwd: job.isolatedRoot, settingsPath: job.settingsPath,
    settingSources: "", claudeExecutable: executable };
  await runWorker(fx.workspace, "mismatched-capability", {
    readJob: async () => job,
    takeJobRequest: async () => ({ ...request, profile: "task", prompt: "synthetic task" }),
    transitionJob: async (_cwd, _id, _statuses, update) => { job = update(job); return job; }
  });
  assert.equal(job.status, "failed");
  assert.match(job.error, /identity or capability mismatch/);
  assert.equal(job.claudePid, undefined);
  await assert.rejects(stat(join(fx.workspace, "agent-output.txt")), { code: "ENOENT" });
});

test("file-only jobs reject an expanded CLI inventory before freezing a patch", { skip: process.platform !== "darwin" }, async () => {
  const fx = await fixture({ verifiedWrite: true, filesOnly: true });
  async function call(name, args) {
    const [response] = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: { workspace_root: fx.workspace, ...args } } }], fx.serverPath);
    assert(!response.result.isError, response.result.structuredContent?.error);
    return response.result.structuredContent;
  }
  for (const extra of ["", "yes"]) {
    fx.env.TEST_EXTRA_TOOL = extra;
    const { id } = await call("claude_write_task_start", { task: "write a file", delegation: brief });
    const deadline = Date.now() + 12000;
    let job;
    do {
      job = await call("claude_job_status", { job_id: id });
      if (["completed", "failed"].includes(job.status)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.equal(job.capability, FILE_CAPABILITY);
    assert.equal(job.status, extra ? "failed" : "completed", job.error);
    if (extra) {
      assert.equal(job.error_kind, "file_contract_invalid");
      assert.equal(job.patch_hash, null);
    } else {
      assert.equal(job.artifact_status, "awaiting_apply");
      assert.equal(job.resume_hint, null);
      const result = await call("claude_job_result", { job_id: id });
      assert.equal(result.resume_hint, null);
      const { args, prompt } = JSON.parse(await readFile(fx.capture, "utf8"));
      assert(prompt.includes("Capability: " + FILE_CAPABILITY));
      assert.deepEqual(JSON.parse(prompt.match(/^Brief: (.+)$/m)[1]), brief);
      assert.equal(args[args.indexOf("--tools") + 1], "Read,Write");
      assert.equal(args.filter(arg => arg === "--no-session-persistence").length, 1);
      assert(!args.includes("--allowedTools"));
    }
    await call("claude_write_task_discard", { job_id: id });
    await assert.rejects(stat(join(fx.workspace, "agent-output.txt")), e => e.code === "ENOENT");
  }
});

test("MCP rejects unknown fields before invoking Claude", async () => {
  const fx = await fixture(), responses = await mcp(fx.env, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "claude_task_readonly", arguments: { workspace_root: fx.workspace, task: "inspect", write: true } } }
  ]);
  const error = responses.find(value => value.id === 2).result;
  assert.equal(error.isError, true);
  assert.match(error.content[0].text, /unrecognized|unknown|write/i);
  await assert.rejects(() => readFile(fx.capture, "utf8"), value => value.code === "ENOENT");
});

test("MCP rejects oversized adversarial focus before invoking Claude", async () => {
  const fx = await fixture(), responses = await mcp(fx.env, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "claude_adversarial_review", arguments: { workspace_root: fx.workspace, focus: "x".repeat(2001) } } }]);
  assert.equal(responses[0].result.isError, true);
  assert.match(responses[0].result.content[0].text, /focus.*too big|focus.*2000/i);
  await assert.rejects(() => readFile(fx.capture, "utf8"), error => error.code === "ENOENT");
});

test("plugin manifest exposes the local MCP server", async () => {
  const manifest = JSON.parse(await readFile(resolve(".codex-plugin/plugin.json"), "utf8")), mcpConfig = JSON.parse(await readFile(resolve(".mcp.json"), "utf8"));
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.deepEqual(mcpConfig.mcpServers["cc-plugin-codex"], { command: "node", args: ["./mcp/server.mjs"], cwd: "." });
});

test("admin and MCP adapters keep transport-neutral service boundaries", async () => {
  const service = await readFile(resolve("scripts/lib/service.mjs"), "utf8"), admin = await readFile(resolve("scripts/claude-admin.mjs"), "utf8"), server = await readFile(resolve("mcp/source/server.mjs"), "utf8"), pkg = JSON.parse(await readFile(resolve("package.json"), "utf8"));
  assert.doesNotMatch(service, /process\.argv|readline|\.\/render\.mjs|mcp\/server/);
  assert.match(admin, /from "#app\/admin-service"/);
  assert.equal(pkg.imports["#app/*"], "./scripts/lib/*.mjs");
  assert.deepEqual(pkg.bin, { "claude-companion-admin": "scripts/claude-admin.mjs" });
  assert.match(server, /from "#app\/service"/);
  assert.doesNotMatch(server, /\.\.\/scripts\/lib\//);
  assert.doesNotMatch(server, /claude-companion|spawn\(/);
});

function mcp(env, messages, executable = serverPath) {
  return new Promise((resolveMcp, reject) => {
    const child = spawn(process.execPath, [executable], { cwd: dirname(dirname(executable)), env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8"); child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; }); child.once("error", reject); child.once("close", code => code === 0 ? resolveMcp(stdout.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse)) : reject(new Error(`MCP exited ${code}: ${stderr}`))); child.stdin.end(`${messages.map(JSON.stringify).join("\n")}\n`);
  });
}

function modernMeta(version = "2026-07-28") {
  return {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": { name: "cc-plugin-codex-test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {}
  };
}

function command(executable, args, cwd) {
  return new Promise((resolveCommand, reject) => { const child = spawn(executable, args, { cwd, shell: false, stdio: "ignore" }); child.once("error", reject); child.once("close", code => code === 0 ? resolveCommand() : reject(new Error(`${executable} exited ${code}`))); });
}
