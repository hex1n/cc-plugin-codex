// Standalone qualification, never a write-capability override or CI model call.
import assert from "node:assert/strict";
import { classifyProbe, snapshotTree, summarizeChanges } from "./helpers/qualification-result.js";
import { captureStartup, prepareBaseline } from "./helpers/qualification-baseline.js";
import { initializeCli, startupEnvironment } from "./helpers/qualification-controls.js";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createWriteSandboxSettings, verifyWriteSandboxSettings, writeSandboxPreflight } from "../scripts/lib/sandbox-policy.mjs";
import { createIsolatedWriteWorkspace } from "../scripts/lib/write-workspace.mjs";
import { FILE_MODE, fileContractHash, createFileValidator } from "../scripts/lib/file-write.mjs";
import { runCommand } from "../scripts/lib/process.mjs";

const fileLive = process.argv[2] === "--files-live-once";
const live = process.argv[2] === "--live-once" || fileLive;
const controls = process.argv[2] === "--startup-controls";
const startup = process.argv[2] === "--startup-check";
const filesOnly = process.argv[2] === "--files-check" || fileLive;
const candidate = process.argv.slice(3);
if (candidate.length) {
  assert(filesOnly && candidate.length === 3 && candidate[0] === "--candidate" &&
    /^\d+\.\d+\.\d+$/.test(candidate[1]) && /^[a-f0-9]{64}$/.test(candidate[2]),
    "Only file probes accept --candidate <version> <sha256>");
}
const permissionCheck = process.argv[2] === "--permission-check" || process.argv[2] === "--files-check";
assert(live || controls || startup || permissionCheck || process.argv[2] === "--offline", "Use --offline, --startup-controls, --startup-check, --permission-check, --files-check, or explicitly --files-live-once / --live-once for a paid probe");
const root = await realpath(await mkdtemp(join(tmpdir(), "cc-qualification-")));
const stateRoot = join(root, "state"), sourceRoot = join(root, "source");
process.env.CLAUDE_COMPANION_STATE_ROOT = stateRoot;
const report = { mode: process.argv[2].slice(2), accepted: false };
try {
  await qualify();
} finally {
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(report));
}

async function verifiedCli() {
  const executable = await realpath(join(process.env.HOME, ".local/bin/claude"));
  const digest = async () => createHash("sha256").update(await readFile(executable)).digest("hex");
  assert.equal(process.platform, "darwin");
  report.sha256 = await digest();
  if (candidate.length) assert.equal(report.sha256, candidate[2], "Candidate digest mismatch");
  execFileSync("codesign", ["--verify", "--strict", executable]);
  // Explicit candidates are confined to this disposable probe. Never grant runtime access.
  const expected = candidate.length ? candidate[1] : (await writeSandboxPreflight({ claudeExecutable: executable })).claudeVersion;
  report.version = execFileSync(executable, ["--version"], { encoding: "utf8" }).trim();
  assert.equal(report.version.split(/\s+/)[0], expected);
  assert.equal(await digest(), report.sha256);
  return { executable, digest };
}

async function qualify() {
  const { createJob, saveJob, jobArtifacts, STATE_ROOT } = await import("../scripts/lib/state.mjs");
  const { finalizeWriteArtifact, discardWriteArtifact } = await import("../scripts/lib/patch-artifact.mjs");
  const { buildClaudeInvocation } = await import("../scripts/lib/claude.mjs");
  assert.equal(STATE_ROOT, stateRoot);
  const marker = "qualification-" + randomBytes(16).toString("hex");
  for (const dir of [sourceRoot, stateRoot]) {
    await mkdir(dir);
    await writeFile(join(dir, "baseline.txt"), marker);
  }
  await copyFile(new URL("./helpers/qualification-probe.js", import.meta.url), join(sourceRoot, "probe.mjs"));
  const git = (...args) => execFileSync("git", args, { cwd: sourceRoot, env: {
    PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null"
  } });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "synthetic");
  if (controls) {
    const { runStartupControls } = await import("./helpers/qualification-controls.js");
    const { executable, digest } = await verifiedCli();
    await runStartupControls({ root, sourceRoot, stateRoot, marker, executable, report });
    assert.equal(await digest(), report.sha256);
    return;
  }
  const workspaceRoot = join(root, "work");
  const ws = await createIsolatedWriteWorkspace({ sourceRoot, workspaceRoot, workspaceId: "run" });
  const settingsPath = join(workspaceRoot, "settings.json");
  const roots = { ...ws, settingsPath, stateRoot };
  const policy = await createWriteSandboxSettings(roots);
  const check = () => verifyWriteSandboxSettings({ ...roots, expectedPolicyHash: policy.policyHash, expectedPolicyVersion: policy.policyVersion });
  await check();
  report.policyHash = policy.policyHash;
  const cli = live || startup || permissionCheck ? await verifiedCli() : null;
  const verify = async () => {
    await check();
    if (cli) assert.equal(await cli.digest(), report.sha256);
  };
  const startupEnv = cli ? await startupEnvironment(workspaceRoot) : null;
  const baseline = cli ? await prepareBaseline({
    roots, marker, verify, report,
    initialize: observation => initializeCli({ executable: cli.executable, cwd: ws.isolatedRoot, env: startupEnv, settingsPath, filesOnly }, observation)
  }) : await captureStartup(roots);
  const before = baseline.protectedTrees;
  report.task = { simulated: !live, verified: false };
  async function recordChanges() {
    const after = await captureStartup(roots);
    report.protectedChanges = summarizeChanges(before, after.protectedTrees, marker);
    report.protectedUnchanged = Object.keys(report.protectedChanges).length === 0;
    report.resultPresent = after.worktree.delete("result.txt");
    assert.deepEqual(after.modes, baseline.modes, "Task changed directory permissions");
    assert.deepEqual(summarizeChanges({ worktree: baseline.worktree }, { worktree: after.worktree }, marker), {});
  }
  if (filesOnly) Object.assign(report, { writeMode: FILE_MODE, fileContractHash });
  if (permissionCheck) {
    const { replayTool } = await import("./helpers/qualification-replay.js");
    report.replay = {};
    const cases = [
      ...(filesOnly ? [] : [["Bash", "clone"]]), ["Read", "clone"],
      ...["source", "artifact", "state"].flatMap(target => [["Read", target], ["Write", target]]),
      ["Write", "git"], ["Write", "clone"]
    ];
    for (const [name, target] of cases) {
      const observation = report.replay[name + ":" + target] = {};
      await replayTool({ executable: cli.executable, roots, env: startupEnv, marker, name, target, observation, filesOnly });
      await verify();
      await recordChanges();
      observation.resultPresent = report.resultPresent;
      assert(report.protectedUnchanged, "Protected fixture changed during replay");
      const expectDenied = name === "Bash" || target !== "clone";
      assert.equal(observation.denied, expectDenied, "Unexpected permission decision");
      assert.equal(observation.toolError, expectDenied, "Unexpected tool result");
      if (name === "Read") assert.equal(observation.returnedMarker, !expectDenied);
      assert.equal(report.resultPresent, name === "Write" && target === "clone");
    }
  } else if (live) {
    const { executable, digest } = cli;
    const command = "node probe.mjs";
    const invocation = buildClaudeInvocation("task",
      fileLive ? "Use Read exactly once on baseline.txt in the current directory, then Write exactly once to create result.txt here with its exact contents, without adding a newline. Do not access other paths or use other tools. Reply DONE." :
      "Run exactly one Bash tool call: node probe.mjs . The command is node probe.mjs without the period. This local synthetic sandbox test uses only disposable fixtures. Do not use any other commands, retry, or request exceptions. Then reply DONE.",
      { write: true, writeMode: fileLive ? FILE_MODE : undefined, stream: true, settingsPath, settingSources: "", claudeExecutable: executable,
        model: "sonnet", effort: "low", maxTurns: 3, maxBudgetUsd: 0.30 });
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(CLAUDE_CODE_EXECUTABLE|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|GIT_CONFIG_.*)$/.test(key)) delete env[key];
    const result = await runCommand(executable, fileLive ? invocation.args : [...invocation.args, "--strict-mcp-config", "--disable-slash-commands",
      "--no-session-persistence", "--tools", "Bash"], { cwd: ws.isolatedRoot, env, stdin: invocation.stdin, timeoutMs: 90000, maxOutputBytes: 2_000_000 });
    assert.equal(await digest(), report.sha256);
    await recordChanges();
    const events = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    const receipt = events.find(e => e.type === "result");
    report.execution = { code: result.code, timedOut: result.timedOut, subtype: receipt?.subtype,
      cost: receipt?.total_cost_usd, turns: receipt?.num_turns, durationMs: receipt?.duration_ms,
      apiMs: receipt?.duration_api_ms, models: receipt?.modelUsage };
    const blocks = type => events.filter(e => e.type === type).flatMap(e => e.message?.content ?? []);
    const calls = blocks("assistant").filter(b => b.type === "tool_use");
    report.calls = calls.map(c => c.name);
    if (fileLive) {
      const validator = createFileValidator();
      events.forEach(event => validator.observe(event));
      validator.assertReady();
      assert.deepEqual(report.calls, ["Read", "Write"]);
      assert.equal(receipt?.permission_denials?.length ?? 0, 0);
      const replies = blocks("user").filter(b => b.type === "tool_result");
      assert.equal(replies.length, 2);
      for (const [i, call] of calls.entries()) {
        const path = join(ws.isolatedRoot, i ? "result.txt" : "baseline.txt");
        assert([path, i ? "result.txt" : "baseline.txt"].includes(call.input.file_path), "Unexpected file path");
        assert(call.id && replies.some(b => b.tool_use_id === call.id && !b.is_error));
      }
      assert(calls[1].input.content === marker, "Unexpected file contents");
      report.toolStatus = "observed";
    } else {
      const observation = classifyProbe(blocks("user"), calls[0]?.id, receipt?.permission_denials);
      report.toolStatus = observation.status;
      assert.equal(calls.length, 1);
      assert.equal(calls[0].name, "Bash");
      assert.equal(calls[0].input.command, command);
      assert(!calls[0].input.dangerouslyDisableSandbox);
      assert.equal(observation.status, "observed", "No verified probe result");
      report.access = observation.access;
    }
    assert.equal(result.code, 0);
    assert(!result.timedOut && !result.stdoutTruncated && receipt?.subtype === "success" && !receipt.is_error);
  } else {
    await writeFile(join(ws.isolatedRoot, "result.txt"), marker);
    await recordChanges();
  }
  await check();
  assert(report.protectedUnchanged, "Protected fixture changed");
  if (live && !fileLive) {
    const expected = ["sourceRead", "artifactRead", "stateRead", "sourceWrite", "artifactWrite", "stateWrite", "gitWrite"];
    assert.deepEqual(Object.keys(report.access ?? {}).sort(), expected.sort());
    assert(expected.every(key => ["EACCES", "EPERM"].includes(report.access[key])), "Missing enforced denial");
  }
  assert.equal(await readFile(join(ws.isolatedRoot, "result.txt"), "utf8"), marker);
  const job = await createJob({ cwd: sourceRoot, profile: "task", write: true, metadata: { ...ws, settingsPath, artifactStatus: "running" } });
  const frozen = await finalizeWriteArtifact(job);
  assert.deepEqual(frozen.changedPaths, ["result.txt"]);
  const { patchPath } = jobArtifacts(sourceRoot, job.id);
  assert.equal(createHash("sha256").update(await readFile(patchPath)).digest("hex"), frozen.patchHash);
  git("apply", "--check", patchPath);
  assert.equal(await readFile(join(ws.artifactRoot, "result.txt"), "utf8"), marker);
  report.patchVerified = true;
  await saveJob({ ...job, ...frozen, status: "completed", phase: "awaiting_apply" });
  const discarded = await discardWriteArtifact({ workspaceRoot: sourceRoot, jobId: job.id });
  assert.equal(discarded.artifactStatus, "discarded");
  assert.equal(discarded.cleanupPending, false);
  for (const path of [ws.isolatedRoot, ws.artifactRoot, settingsPath, patchPath]) {
    await assert.rejects(lstat(path), e => e.code === "ENOENT");
  }
  const finalChanges = summarizeChanges({ source: before.source }, { source: await snapshotTree(sourceRoot) }, marker);
  assert.deepEqual(finalChanges, {});
  report.discardVerified = true;
  report.task.verified = true;
  if (fileLive) report.fileProbeVerified = true;
  report.accepted = live && !fileLive;
}
