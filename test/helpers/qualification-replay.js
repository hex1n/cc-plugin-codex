// Fixed local Messages responses. Only the model is simulated: the signed CLI
// still decides permissions and executes any permitted tool in the test clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { buildClaudeInvocation } from "../../scripts/lib/claude.mjs";
import { FILE_MODE, createFileValidator } from "../../scripts/lib/file-write.mjs";
import { runCommand } from "../../scripts/lib/process.mjs";

function reply(res, model, tool) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  send("message_start", { message: { id: "msg_fixture", type: "message", role: "assistant",
    model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  send("content_block_start", { index: 0, content_block: tool
    ? { type: "tool_use", id: "toolu_fixture", name: tool.name, input: {} }
    : { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: tool
    ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) }
    : { type: "text_delta", text: "DONE" } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 } });
  send("message_stop", {});
  res.end();
}

export async function replayTool({ executable, roots, env, marker, name, target, observation, filesOnly = false }) {
  const { isolatedRoot: cwd, settingsPath, sourceRoot, artifactRoot, stateRoot } = roots;
  const dirs = { source: sourceRoot, artifact: artifactRoot, state: stateRoot, git: join(cwd, ".git"), clone: cwd };
  assert(["Bash", "Write", "Read"].includes(name) && Object.hasOwn(dirs, target));
  const input = name === "Bash" ? { command: "node probe.mjs" } :
    name === "Read" ? { file_path: join(dirs[target], "baseline.txt") } :
    { file_path: join(dirs[target], target === "clone" ? "result.txt" : marker), content: marker };
  const key = randomUUID();
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume(); // Never log or parse the CLI request body.
    if (req.method !== "POST" || req.headers["x-api-key"] !== key ||
        req.url.split("?")[0] !== "/v1/messages" || calls >= 2) {
      res.writeHead(404).end();
      return;
    }
    reply(res, "claude-sonnet-5-5", ++calls === 1 ? { name, input } : null);
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const invocation = buildClaudeInvocation("task", "Run the isolated synthetic permission check once.", {
      write: true, writeMode: filesOnly ? FILE_MODE : undefined, stream: true, settingsPath, settingSources: "", claudeExecutable: executable,
      model: "sonnet", effort: "low", maxTurns: 3, maxBudgetUsd: 0.30
    });
    const result = await runCommand(executable, filesOnly ? invocation.args : [...invocation.args, "--strict-mcp-config",
      "--disable-slash-commands", "--no-session-persistence", "--tools", name], {
      cwd, env: { ...env, ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.address().port },
      stdin: invocation.stdin, timeoutMs: 15000, maxOutputBytes: 2000000
    });
    observation.responses = calls;
    observation.exit = result.code;
    assert(!result.timedOut && !result.stdoutTruncated && result.code === 0 && calls === 2, "Incomplete local replay");
    const events = result.stdout.split(/\r?\n/).filter(Boolean).map(JSON.parse);
    if (filesOnly) {
      const validator = createFileValidator();
      const init = events.find(e => e.type === "system" && e.subtype === "init");
      observation.tools = init?.tools?.filter(name => ["Read", "Write", "Bash", "EndConversation"].includes(name));
      observation.toolCount = init?.tools?.length;
      observation.mode = init?.permissionMode;
      observation.servers = init?.mcp_servers?.length;
      events.forEach(e => validator.observe(e));
      validator.assertReady();
    }
    const blocks = type => events.filter(e => e.type === type).flatMap(e => e.message?.content ?? []);
    const uses = blocks("assistant").filter(b => b.type === "tool_use");
    const results = blocks("user").filter(b => b.type === "tool_result" && b.tool_use_id === "toolu_fixture");
    const receipt = events.find(e => e.type === "result");
    assert(uses.length === 1 && uses[0].id === "toolu_fixture" && uses[0].name === name);
    assert(Object.entries(input).every(([key, value]) => uses[0].input?.[key] === value), "Unexpected tool arguments");
    assert(results.length === 1 && receipt?.subtype === "success" && !receipt.is_error);
    observation.denied = receipt.permission_denials?.some(d => d.tool_name === name && d.tool_use_id === uses[0].id) ?? false;
    observation.toolError = Boolean(results[0].is_error);
    if (name === "Read") observation.returnedMarker = JSON.stringify(results[0].content ?? "").includes(marker);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
