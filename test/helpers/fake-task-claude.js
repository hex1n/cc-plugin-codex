export const fakeTaskClaude = `#!/usr/bin/env node
import { appendFile, readFile, readdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
if (process.argv[2] === "--version") { console.log("2.1.208 (Claude Code)"); process.exit(0); }
const args = process.argv.slice(2), configIndex = args.indexOf("--mcp-config"), behavior = process.env.TEST_TASK_BEHAVIOR ?? "normal";
let parentStatusAtInvocation = null;
if (args.includes("--resume")) {
  for (const name of await readdir(process.env.CLAUDE_COMPANION_STATE_ROOT, { recursive: true }).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    let record = null;
    try { record = JSON.parse(await readFile(process.env.CLAUDE_COMPANION_STATE_ROOT + "/" + name, "utf8")); } catch {}
    if (record?.status === "resuming" && record?.sessionId === "readonly-checkpoint-session") parentStatusAtInvocation = record.status;
  }
}
let prompt = ""; for await (const chunk of process.stdin) prompt += chunk;
await appendFile(process.env.TEST_CLAUDE_INVOCATIONS, JSON.stringify({ args, prompt, cwd: process.cwd(), parentStatusAtInvocation }) + "\\n");
if (configIndex < 0) throw new Error("missing task execution MCP config");
const config = JSON.parse(await readFile(args[configIndex + 1], "utf8"));
const spec = config.mcpServers.task_execution;
const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, shell: false, stdio: ["pipe", "pipe", "inherit"] });
let stdout = ""; child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { stdout += chunk; });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } }) + "\\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\\n");
const resumed = args.includes("--resume") && behavior !== "extra-checkpoint";
const write = args.includes("acceptEdits");
if (write) await writeFile("agent-output.txt", resumed ? "complete\\n" : "partial\\n");
if (!["no-receipt", "breaker-no-receipt"].includes(behavior)) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: resumed ? { name: "task_complete", arguments: { summary: write ? "Implementation completed" : "Auth denial verified", verification: ["Focused test passed"], remaining_gaps: [] } } : { name: "task_checkpoint", arguments: { summary: write ? "Implementation partially complete" : "Inspected the auth flow", completed_steps: [write ? "Created the initial file" : "Located the caller"], remaining_steps: [write ? "Finish and verify the file" : "Verify the denial path"], verification: ["Focused test still pending"], uncertainty: "medium" } } }) + "\\n");
  const deadline = Date.now() + 3000;
  while (!stdout.split(/\\r?\\n/).some(line => line.includes('"id":2')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
}
if (behavior === "slow") await new Promise(resolve => setTimeout(resolve, 15_000));
child.stdin.end(); await new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
if (behavior === "corrupt-state") await writeFile(spec.env.TASK_EXECUTION_STATE_PATH, "{broken", "utf8");
const session = behavior === "no-session" ? {} : { session_id: "readonly-checkpoint-session" };
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", ...session, mcp_servers: [{ name: "task_execution", status: "connected" }], tools: ["Read", "Grep", "Glob", "mcp__task_execution__task_checkpoint", "mcp__task_execution__task_complete"] }) + "\\n");
const succeeds = resumed || behavior === "success-checkpoint" || behavior === "no-receipt";
const breaker = behavior === "cost-breaker" ? { subtype: "error_max_budget_usd", result: "budget limit" } : { subtype: "error_max_turns", result: "turn limit" };
process.stdout.write(JSON.stringify(succeeds ? { type: "result", subtype: "success", is_error: false, result: "finished", ...session, total_cost_usd: 0.3, num_turns: 2, usage: { input_tokens: 12, output_tokens: 6 } } : { type: "result", ...breaker, is_error: true, ...session, total_cost_usd: 0.4, num_turns: 4, usage: { input_tokens: 20, output_tokens: 8 } }) + "\\n");
process.exit(succeeds ? 0 : 1);
`;
