import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { access, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";

const expectedSha = "65f4f3b6c732e4207d2aec33a56242f7d56174de531c76ac7ac5af402dc62136";
const sha = data => createHash("sha256").update(data).digest("hex");

export async function verifyInstalledFiles({ pluginRoot, workspace, root, liveFiles, command, withSession, codexExecutable }) {
  const executable = await realpath(join(homedir(), ".local/bin/claude"));
  assert.equal(sha(await readFile(executable)), expectedSha);
  await command("codesign", ["--verify", "--strict", executable], workspace);
  const load = name => import(pathToFileURL(join(pluginRoot, "scripts/lib", name + ".mjs")).href);
  const { writeSandboxPreflight } = await load("sandbox-policy");
  const { FILE_MODE, FILE_CAPABILITY, createFileValidator } = await load("file-write");
  const preflight = await writeSandboxPreflight({ claudeExecutable: executable });
  assert.equal(preflight.writeMode, FILE_MODE);
  assert.equal(preflight.claudeVersion, "2.1.346");
  // A temporary Codex home does not necessarily set PLUGIN_DATA for MCP.
  // Scope paths on this disposable install only. Do not replace the server,
  // launch arguments, executable identity, or compatibility manifest.
  const configPath = join(pluginRoot, ".mcp.json");
  assert(resolveInside(await realpath(root), await realpath(configPath)));
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const server = config.mcpServers["cc-plugin-codex"];
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["./mcp/server.mjs"]);
  const state = join(root, "state"), writes = join(root, "writes");
  server.env = { ...server.env, CLAUDE_CODE_EXECUTABLE: executable,
    CLAUDE_COMPANION_STATE_ROOT: state, CLAUDE_COMPANION_WRITE_ROOT: writes,
    CLAUDE_COMPANION_CONFIG_ROOT: join(root, "config"), CLAUDE_COMPANION_CONFIG_FILE: join(root, "config.json") };
  await writeFile(configPath, JSON.stringify(config));
  const report = { host: (await command(codexExecutable, ["--version"], workspace)).stdout.trim(),
    writeMode: preflight.writeMode, version: preflight.claudeVersion, sha256: expectedSha, live: liveFiles, passed: false };
  try {
    await withSession(async call => {
      const doctor = await call("claude_doctor", { workspace_root: workspace });
      report.installed = await realpath(doctor.plugin.root) === await realpath(pluginRoot);
      report.authenticated = doctor.claude.authenticated;
      report.versionMatch = /^2\.1\.346\b/.test(doctor.claude.version);
      report.isolatedState = doctor.state.root === state;
      assert(report.installed && report.authenticated && report.versionMatch && report.isolatedState,
        "Installed plugin, authentication, version or state isolation not confirmed");
      if (!liveFiles) return;
      const marker = randomBytes(16).toString("hex");
      await writeFile(join(workspace, "input.txt"), marker);
      const source = async () => (await command("git", ["--no-optional-locks", "status", "--porcelain=v1", "-uall"], workspace)).stdout;
      const original = await source();
      const launch = await call("claude_write_task_start", {
        workspace_root: workspace, task_profile: "quick", model: "sonnet", effort: "low",
        task: "Use Read once on input.txt in this isolated clone, then use Write once to copy its exact text to result.txt, with no added newline. Use no other tools or paths. Verify by comparing the two tool inputs and receipts. Reply DONE only.",
        max_turns: 3, finalize_at_turn: 2, max_budget_usd: 0.30, timeout_ms: 90000
      });
      const key = { workspace_root: workspace, job_id: launch.id };
      assert.equal(launch.capability, FILE_CAPABILITY);
      assert.equal(launch.claude_executable_sha256, expectedSha);
      const deadline = Date.now() + 105000;
      let job = launch;
      while (["queued", "starting", "running"].includes(job.status) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 500));
        job = await call("claude_job_status", key);
      }
      report.status = job.status;
      report.errorKind = job.error_kind;
      report.artifact = job.artifact_status;
      report.usage = { requested: job.requested_model, models: job.effective_models, cost: job.total_cost_usd,
        turns: job.num_turns, durationMs: job.duration_ms, apiMs: job.duration_api_ms, modelUsage: job.model_usage };
      assert.equal(job.status, "completed");
      assert.equal(job.phase, "awaiting_apply");
      assert.equal(job.artifact_status, "awaiting_apply");
      assert(job.sandbox_required && job.sandbox_verified && !job.recovery_required);
      assert.equal(job.sandbox_policy_hash, preflight.policyHash);
      assert.deepEqual(job.changed_paths, ["result.txt"]);
      const dir = join(state, sha(await realpath(workspace)).slice(0, 16));
      const record = JSON.parse(await readFile(join(dir, job.id + ".json"), "utf8"));
      for (const path of [record.isolatedRoot, record.artifactRoot, record.settingsPath]) {
        assert(resolveInside(writes, await realpath(path)), "Unexpected write path");
      }
      const patchPath = join(dir, job.id + ".patch");
      const patch = await readFile(patchPath);
      assert.equal(sha(patch), job.patch_hash);
      await command("git", ["apply", "--check", patchPath], workspace);
      for (const base of [record.isolatedRoot, record.artifactRoot]) {
        assert(await readFile(join(base, "result.txt"), "utf8") === marker, "Marker mismatch");
      }
      const events = (await readFile(join(dir, job.id + ".stdout.log"), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
      const validator = createFileValidator();
      events.forEach(event => validator.observe(event));
      validator.assertReady();
      const calls = events.filter(e => e.type === "assistant").flatMap(e => e.message.content).filter(b => b.type === "tool_use");
      report.calls = calls.map(c => c.name);
      assert.deepEqual(report.calls, ["Read", "Write"]);
      assert(calls[1].input.content === marker);
      assert.equal(events.find(e => e.type === "result")?.permission_denials?.length ?? 0, 0);
      report.patchVerified = true;
      const result = await call("claude_job_result", key);
      report.usage.tokens = result.total_tokens;
      assert.equal(result.ok, true);
      assert.equal(await source(), original);
      const discarded = await call("claude_write_task_discard", key);
      assert.equal(discarded.artifact_status, "discarded");
      assert.equal(discarded.cleanup_pending, false);
      for (const path of [record.isolatedRoot, record.artifactRoot, record.settingsPath, patchPath, join(workspace, "result.txt")]) {
        await assert.rejects(access(path), e => e.code === "ENOENT");
      }
      assert.equal(await source(), original);
      assert(await readFile(join(workspace, "input.txt"), "utf8") === marker);
      assert((await readdir(writes)).length === 0);
      report.discardVerified = true;
    }, true);
    report.passed = true;
  } finally {
    console.log(JSON.stringify(report));
  }
}

function resolveInside(root, path) {
  return path.startsWith(root + sep) && !path.split(sep).includes("..");
}
