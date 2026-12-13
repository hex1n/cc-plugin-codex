// Optional local App Server smoke test. No model turn, installation or config file edits.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL("../", import.meta.url));

if (process.argv[2] === "--probe") {
  const { openSnapshotStore } = await import("../scripts/lib/sqlite-snapshot-store.mjs");
  const root = await mkdtemp(join(tmpdir(), "cc-host-sqlite-"));
  try {
    const path = join(root, "store");
    const store = openSnapshotStore(path, { create: true });
    let id;
    try {
      const at = new Date().toISOString();
      ({ id } = await store.lifecycle.create(root, at));
      await store.lifecycle.transition(root, id, { operationId: "start", expectedRevision: 0,
        from: "starting", to: "running", at });
    } finally { store.close(); }
    const reopened = openSnapshotStore(path);
    try { assert.equal((await reopened.lifecycle.read(root, id)).revision, 1); }
    finally { reopened.close(); }
    await writeFile(join(process.argv[3], "verified.json"),
      JSON.stringify({ node: process.version, sqlite: process.versions.sqlite, reopened: true }),
      { flag: "wx", mode: 0o600 });
  } finally { await rm(root, { recursive: true, force: true }); }
  await import("../mcp/server.mjs");
} else {
  const dir = await mkdtemp(join(tmpdir(), "cc-host-probe-"));
  const name = "cc_sqlite_probe_" + process.pid;
  const config = JSON.parse(await readFile(join(repo, ".mcp.json"), "utf8"));
  const command = config.mcpServers["cc-plugin-codex"].command;
  assert.equal(command, "node");
  const override = "mcp_servers." + name + "={command=" + JSON.stringify(command) +
    ",args=" + JSON.stringify([here, "--probe", dir]) + ",cwd=" + JSON.stringify(repo) + "}";
  const child = spawn("codex", ["app-server", "--stdio", "-c", override], {
    cwd: dir, stdio: ["pipe", "pipe", "ignore"], shell: false
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  const timer = setTimeout(() => child.kill(), 30000);
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "cc_sqlite_check", version: "1" }, capabilities: { experimentalApi: true }
    } });
    let verified = false;
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (message.id !== 1 && message.id !== 2) continue;
      if (message.error) throw new Error("App Server request failed: " + message.error.code);
      if (message.id === 1) {
        send({ method: "initialized", params: {} });
        send({ id: 2, method: "mcpServerStatus/list", params: { detail: "full" } });
      } else {
        const server = message.result.data.find(entry => entry.name === name);
        assert.ok(server, "Probe missing from server inventory");
        const tools = Object.keys(server.tools);
        assert.ok(tools.includes("claude_job_status"), "Missing plugin tools");
        const report = JSON.parse(await readFile(join(dir, "verified.json"), "utf8"));
        console.log(JSON.stringify({ ...report, tools: tools.length }));
        verified = true;
        break;
      }
    }
    assert.ok(verified, "App Server ended without a verified result");
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 2000);
    try { await closed; } finally {
      clearTimeout(stop);
      await rm(dir, { recursive: true, force: true });
    }
  }
}
