#!/usr/bin/env node

import { access, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const verifier = resolve(root, "test", "verify-installed-host-routing.mjs");
const candidates = [
  { name: "codex-cli", executable: process.env.CC_PLUGIN_CODEX_EXECUTABLE || "codex" }
];

if (process.env.CC_PLUGIN_DESKTOP_CODEX_EXECUTABLE) {
  candidates.push({ name: "desktop-codex", executable: process.env.CC_PLUGIN_DESKTOP_CODEX_EXECUTABLE });
} else if (process.platform === "darwin") {
  const resources = "/Applications/ChatGPT.app/Contents/Resources";
  const bundled = `${resources}/codex-cli/CodexCLI.app/Contents/MacOS/codex`;
  candidates.push({ name: "desktop-codex", executable: await executableExists(bundled) ? bundled : `${resources}/codex` });
}

const results = [];
const seen = new Set();
for (const candidate of candidates) {
  if (candidate.executable.includes("/") && !await executableExists(candidate.executable)) {
    results.push({ ...candidate, available: false, feature_enabled: false, protocol_version: null, discovery: null });
    continue;
  }
  const identity = candidate.executable.includes("/") ? await realpath(candidate.executable) : candidate.executable;
  if (seen.has(identity)) continue;
  seen.add(identity);
  const version = await command(candidate.executable, ["--version"]);
  const features = await command(candidate.executable, ["features", "list"]);
  const featureEnabled = /^mcp_2026_07_28\s+.+\s+true\s*$/m.test(features.stdout);
  const verification = await command(process.execPath, [verifier, ...(process.argv.includes("--candidate") ? ["--candidate"] : [])], {
    ...process.env,
    CC_PLUGIN_CODEX_EXECUTABLE: candidate.executable
  });
  let evidence = null;
  if (verification.code === 0) {
    const lastLine = verification.stdout.trim().split(/\r?\n/).at(-1);
    evidence = JSON.parse(lastLine);
  }
  const strictGatePassed = verification.code === 0 && evidence?.protocol_version === "2026-07-28" && evidence?.discovery === "server/discover";
  results.push({
    name: candidate.name,
    executable: candidate.executable,
    available: version.code === 0,
    version: version.stdout.trim() || null,
    feature_enabled: featureEnabled,
    protocol_version: evidence?.protocol_version ?? null,
    discovery: evidence?.discovery ?? null,
    strict_gate_passed: strictGatePassed,
    fresh_sessions: evidence?.fresh_sessions ?? null,
    operations: evidence?.operations ?? null,
    legacy_initialize_requests: evidence?.legacy_initialize_requests ?? null,
    checks: evidence?.evidence ?? [],
    failure: strictGatePassed ? null : verification.code === 0
      ? `Codex host selected ${evidence?.discovery ?? "an unknown handshake"} (${evidence?.protocol_version ?? "unknown protocol"})`
      : conciseFailure(verification.stderr)
  });
}

const accepted = results.length > 0 && results.every(result =>
  result.available && result.feature_enabled && result.strict_gate_passed &&
  result.protocol_version === "2026-07-28" && result.discovery === "server/discover"
);
process.stdout.write(`${JSON.stringify({
  criterion: process.argv.includes("--candidate") ? "mcp-2026-candidate-hosts" : "mcp-2026-hosts-complete",
  accepted,
  hosts: results
}, null, 2)}\n`);
if (!accepted) process.exitCode = 1;

async function executableExists(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function command(executable, args, env = process.env) {
  return new Promise(resolveCommand => {
    const child = spawn(executable, args, { cwd: root, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", error => resolveCommand({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.once("close", code => resolveCommand({ code: code ?? 1, stdout, stderr }));
  });
}

function conciseFailure(stderr) {
  const assertion = stderr.split(/\r?\n/).map(line => line.trim()).find(line =>
    line.includes("Codex host did not use MCP 2026") || line.includes("AssertionError")
  );
  return assertion ?? (stderr.trim().slice(0, 500) || "host verification failed");
}
