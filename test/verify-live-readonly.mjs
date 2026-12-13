import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callMcpRaw } from "./helpers/mcp-client.js";

// Never include this paid probe in check, CI, or automatic retries.
if (process.argv[2] !== "--live-once") throw new Error("Explicit --live-once required (one Sonnet request, $0.20 soft budget)");
const root = await mkdtemp(join(tmpdir(), "cc-live-readonly-"));
try {
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  const token = randomBytes(12).toString("hex");
  const file = join(workspace, "probe.txt");
  await writeFile(file, token);
  const [archive] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root], { encoding: "utf8" }));
  execFileSync("tar", ["-xzf", join(root, archive.filename), "-C", root]);
  const response = await callMcpRaw({
    ...process.env, CLAUDE_CODE_EXECUTABLE: "claude",
    CLAUDE_COMPANION_CONFIG_FILE: join(root, "config.json"),
    CLAUDE_COMPANION_CONFIG_ROOT: join(root, "config"),
    CLAUDE_COMPANION_STATE_ROOT: join(root, "state")
  }, "claude_task_readonly", {
    workspace_root: workspace, task_profile: "quick", model: "sonnet", effort: "low",
    max_turns: 3, finalize_at_turn: 2, max_budget_usd: 0.2, timeout_ms: 60000, background: false,
    task: "Use only Read on ./probe.txt. Return exactly its text, without formatting. Do not edit files or access other paths."
  }, join(root, "package", "mcp", "server.mjs"));
  const data = response.result?.structuredContent ?? {};
  const matched = data.result?.trim() === token;
  const unchanged = await readFile(file, "utf8") === token &&
    (await readdir(workspace)).sort().join(",") === ".git,probe.txt";
  const { requested_model, effective_models, total_tokens, total_cost_usd, num_turns,
    duration_ms, duration_api_ms, usage, model_usage, error_kind, budget } = data;
  console.log(JSON.stringify({ matched, unchanged, requested_model, effective_models, total_tokens,
    total_cost_usd, num_turns, duration_ms, duration_api_ms, usage, model_usage, error_kind,
    budget, rpc_error: response.error?.code }));
  assert(data.ok && !response.result.isError && matched && unchanged, "Live read-only probe failed");
} finally {
  await rm(root, { recursive: true, force: true });
}
