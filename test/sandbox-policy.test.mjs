import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  SANDBOX_POLICY_VERSION,
  SANDBOX_MODE,
  createWriteSandboxSettings,
  evaluateSandboxCompatibility,
  sandboxPolicyHash,
  writeSandboxPreflight
} from "../scripts/lib/sandbox-policy.mjs";
import { FILE_MODE, fileContractHash, createFileValidator } from "../scripts/lib/file-write.mjs";
import { buildClaudeInvocation } from "../scripts/lib/claude.mjs";
import { prepareNegativePreflight } from "./helpers/negative-preflight.js";

const verifiedExecutableSha256 = "051c7f28871b158132ac03a6140f2f2ab4046b18ecc4f7a91a2ac4d54774551e";
const compatibleManifest = {
  schemaVersion: 1,
  policyVersion: SANDBOX_POLICY_VERSION,
  policyHash: sandboxPolicyHash(),
  entries: [{ claudeVersion: "2.1.208", platform: "darwin", executableSha256: verifiedExecutableSha256, backend: "standalone-clone-v1", writeMode: SANDBOX_MODE, enforcementVerified: true }]
};

test("file-only admission binds the executable, policy and separately verified tool contract", () => {
  const entry = { ...compatibleManifest.entries[0], writeMode: FILE_MODE, fileContractHash, fileToolsVerified: true, enforcementVerified: false };
  const evaluate = entries => evaluateSandboxCompatibility({ ...entry, prerequisites: { available: true },
    manifest: { ...compatibleManifest, entries } });
  assert.equal(evaluate([entry]).writeMode, FILE_MODE);
  assert.equal(evaluate([entry, compatibleManifest.entries[0]]).available, false);
  for (const patch of [{ fileToolsVerified: false }, { fileContractHash: "old" }, { writeMode: undefined }, { writeMode: "unknown" }]) {
    assert.equal(evaluate([{ ...entry, ...patch }]).available, false);
  }
});

test("every shipped file-only record requires an exact identity and never implies a shell", async () => {
  const manifest = JSON.parse(await readFile("config/sandbox-compatibility.json", "utf8"));
  const entries = manifest.entries.filter(entry => entry.writeMode === FILE_MODE);
  assert(entries.length > 0);
  const evidence = await readFile("docs/file-write-qualification.md", "utf8");
  const qualified = evidence.split(/^## /m).filter(section => section.startsWith("macOS ")).map(section => ({
    platform: "darwin",
    claudeVersion: section.match(/^macOS (\d+\.\d+\.\d+)$/m)?.[1],
    executableSha256: section.match(/^- Claude CLI SHA-256: `([a-f0-9]{64})`$/m)?.[1]
  }));
  assert(qualified.length > 0);
  for (const identity of qualified) {
    const result = evaluateSandboxCompatibility({ manifest, prerequisites: { available: true }, ...identity });
    assert.equal(result.writeMode, FILE_MODE, result.reason);
  }
  for (const entry of entries) {
    const { platform, claudeVersion, executableSha256, backend } = entry;
    const identity = { platform, claudeVersion, executableSha256 };
    assert(qualified.some(record => record.platform === platform && record.claudeVersion === claudeVersion &&
      record.executableSha256 === executableSha256), "Missing independent qualification evidence");
    const evaluate = patch => evaluateSandboxCompatibility({ manifest, prerequisites: { available: true }, ...identity, ...patch });
    assert.equal(evaluate({}).writeMode, FILE_MODE);
    for (const patch of [{ platform: "unknown" }, { claudeVersion: "0.0.0" }, { executableSha256: "0".repeat(64) }]) {
      assert.equal(evaluate(patch).available, false);
    }
    const stripped = { ...identity, backend, enforcementVerified: true };
    for (const candidate of [stripped, { ...entry, enforcementVerified: true }, { ...entry, fileContractHash: "stale" },
      { ...entry, writeMode: SANDBOX_MODE, enforcementVerified: true }]) {
      assert.equal(evaluate({ manifest: { ...manifest, entries: [candidate] } }).available, false);
    }
  }
});

test("multiple CLI releases and same-version rebuilds are independent grants", () => {
  const file = { ...compatibleManifest.entries[0], writeMode: FILE_MODE, fileContractHash,
    fileToolsVerified: true, enforcementVerified: false };
  const builds = ["7.8.9", "7.8.10", "7.8.10"].map((claudeVersion, i) => ({
    ...file, claudeVersion, executableSha256: String(i + 1).repeat(64)
  }));
  const evaluate = (identity, entries = builds) => evaluateSandboxCompatibility({
    ...identity, prerequisites: { available: true }, manifest: { ...compatibleManifest, entries }
  });
  for (const build of builds) assert.equal(evaluate(build).writeMode, FILE_MODE);
  assert.equal(evaluate({ ...builds[0], claudeVersion: builds[1].claudeVersion }).available, false);
  assert.equal(evaluate({ ...builds[1], executableSha256: "a".repeat(64) }).available, false);
  assert.equal(evaluate(builds[0], [...builds, { ...builds[0], claudeVersion: "7.8.11" }]).available, false);
});

test("file-only invocation rejects resume, leases and unexpected tool events", () => {
  const options = { writeMode: FILE_MODE, write: true, stream: true, settingSources: "", settingsPath: "/synthetic" };
  for (const patch of [{ resume: "old" }, { continueSession: true }, { taskExecution: {} }, { write: false }, { settingSources: null }]) {
    assert.throws(() => buildClaudeInvocation("task", "test", { ...options, ...patch }), /file-only/);
  }
  const init = { type: "system", subtype: "init", permissionMode: "acceptEdits", tools: ["Read", "Write"], mcp_servers: [] };
  const validator = createFileValidator();
  assert.throws(() => validator.assertReady());
  for (const patch of [{ tools: ["Read", "Read"] }, { mcp_servers: [{ name: "extra" }] }, { permissionMode: "auto" }]) {
    assert.throws(() => createFileValidator().observe({ ...init, ...patch }));
  }
  validator.observe(init);
  assert.throws(() => validator.observe({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }));
});

test("sandbox compatibility fails closed on version, platform, policy, or prerequisites", () => {
  assert.deepEqual(evaluateSandboxCompatibility({ manifest: compatibleManifest, claudeVersion: "2.1.208", executableSha256: verifiedExecutableSha256, platform: "darwin", prerequisites: { available: true } }), { available: true, backend: "standalone-clone-v1", writeMode: SANDBOX_MODE, reason: null });
  for (const input of [
    { claudeVersion: "2.1.209", platform: "darwin", prerequisites: { available: true }, reason: /version/i },
    { claudeVersion: "2.1.208", platform: "linux", prerequisites: { available: true }, reason: /platform|compatibility/i },
    { claudeVersion: "2.1.208", platform: "darwin", prerequisites: { available: false, reason: "seatbelt missing" }, reason: /seatbelt missing/i },
    { claudeVersion: "2.1.208", platform: "darwin", prerequisites: { available: true }, manifest: { ...compatibleManifest, policyHash: "wrong" }, reason: /policy hash/i }
  ]) {
    const result = evaluateSandboxCompatibility({ manifest: input.manifest ?? compatibleManifest, claudeVersion: input.claudeVersion, executableSha256: verifiedExecutableSha256, platform: input.platform, prerequisites: input.prerequisites });
    assert.equal(result.available, false);
    assert.match(result.reason, input.reason);
  }
});

test("write sandbox settings disable fallback and deny source and sensitive paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "sandbox-policy-test-")), settingsPath = join(root, "settings.json"), sourceRoot = join(root, "source"), isolatedRoot = join(root, "isolated"), artifactRoot = join(root, "artifact"), stateRoot = join(root, "state");
  const created = await createWriteSandboxSettings({ settingsPath, sourceRoot, isolatedRoot, artifactRoot, stateRoot });
  assert.equal(created.policyVersion, SANDBOX_POLICY_VERSION);
  assert.equal(created.policyHash, sandboxPolicyHash());
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.equal(settings.permissions.defaultMode, "acceptEdits");
  assert.equal(settings.sandbox.enabled, true);
  assert.equal(settings.sandbox.failIfUnavailable, true);
  assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
  assert(settings.sandbox.filesystem.denyWrite.includes(sourceRoot));
  assert(settings.sandbox.filesystem.denyWrite.includes(artifactRoot));
  assert(settings.sandbox.filesystem.denyWrite.includes(join(isolatedRoot, ".git")));
  assert(settings.sandbox.filesystem.denyRead.includes(sourceRoot));
  assert(settings.sandbox.filesystem.denyRead.includes(stateRoot));
  assert(!settings.sandbox.filesystem.denyWrite.includes(isolatedRoot));
  assert.equal((await stat(settingsPath)).mode & 0o777, 0o600);
  const invocation = buildClaudeInvocation("task", "probe", { write: true, claudeExecutable: "/verified/claude", model: "sonnet", maxTurns: 4, maxBudgetUsd: 2.5, settingsPath, settingSources: "" }), sources = invocation.args.indexOf("--setting-sources"), localSettings = invocation.args.indexOf("--settings");
  assert.equal(invocation.command, "/verified/claude"); assert.equal(invocation.args[sources + 1], ""); assert.equal(invocation.args[localSettings + 1], settingsPath);
  assert(invocation.args.includes("acceptEdits")); assert.equal(invocation.args[invocation.args.indexOf("--model") + 1], "sonnet"); assert.equal(invocation.args[invocation.args.indexOf("--max-turns") + 1], "4"); assert.equal(invocation.args[invocation.args.indexOf("--max-budget-usd") + 1], "2.5");
});

test("runtime preflight rejects an unverified Claude version before workspace creation", async t => {
  const root = await mkdtemp(join(tmpdir(), "sandbox-preflight-test-")), fake = join(root, "claude"), manifestPath = join(root, "compatibility.json");
  await prepareNegativePreflight(t, root);
  await writeFile(fake, "#!/bin/sh\necho '9.9.9 (Claude Code)'\n");
  await import("node:fs/promises").then(({ chmod }) => chmod(fake, 0o755));
  const fakeSha = createHash("sha256").update(await readFile(fake)).digest("hex");
  const entry = { ...compatibleManifest.entries[0], platform: process.platform, executableSha256: fakeSha };
  await writeFile(manifestPath, `${JSON.stringify({ ...compatibleManifest, entries: [entry] })}\n`);
  await assert.rejects(() => writeSandboxPreflight({ claudeExecutable: fake, compatibilityPath: manifestPath }), error => {
    assert.equal(error.errorKind, "write_capability_unavailable");
    assert.match(error.message, /version/i);
    return true;
  });
});

test("a version-spoofing wrapper is rejected by executable identity before invocation", async t => {
  const root = await mkdtemp(join(tmpdir(), "sandbox-identity-test-")), marker = join(root, "called"), fake = join(root, "claude"), manifestPath = join(root, "compatibility.json");
  await prepareNegativePreflight(t, root);
  await writeFile(fake, `#!/bin/sh\ntouch ${marker}\necho '2.1.208 (Claude Code)'\n`); await chmod(fake, 0o755); await writeFile(manifestPath, `${JSON.stringify(compatibleManifest)}\n`);
  await assert.rejects(() => writeSandboxPreflight({ claudeExecutable: fake, compatibilityPath: manifestPath }), error => error.errorKind === "write_capability_unavailable" && /identity/i.test(error.message));
  await assert.rejects(() => stat(marker), error => error.code === "ENOENT");
});

test("missing platform prerequisites fail before the Claude executable is called", async () => {
  const root = await mkdtemp(join(tmpdir(), "sandbox-prerequisite-test-")), marker = join(root, "called"), fake = join(root, "claude"), manifestPath = join(root, "compatibility.json");
  await writeFile(fake, `#!/bin/sh\ntouch ${marker}\necho '2.1.208 (Claude Code)'\n`); await chmod(fake, 0o755); await writeFile(manifestPath, `${JSON.stringify(compatibleManifest)}\n`);
  await assert.rejects(() => writeSandboxPreflight({ claudeExecutable: fake, compatibilityPath: manifestPath, platform: "win32" }), error => error.errorKind === "write_capability_unavailable" && /not supported/i.test(error.message));
  await assert.rejects(() => stat(marker), error => error.code === "ENOENT");
});
