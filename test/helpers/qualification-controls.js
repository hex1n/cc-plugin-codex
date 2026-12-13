// No user message, model turn, inherited credentials, or production plugin config.
import assert from "node:assert/strict";
import { join } from "node:path";
import { lstat, mkdir, utimes } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createIsolatedWriteWorkspace } from "../../scripts/lib/write-workspace.mjs";
import { createWriteSandboxSettings, verifyWriteSandboxSettings } from "../../scripts/lib/sandbox-policy.mjs";
import { fileArgs } from "../../scripts/lib/file-write.mjs";
import { runCommand } from "../../scripts/lib/process.mjs";
import { snapshotTree, summarizeChanges } from "./qualification-result.js";

export async function startupEnvironment(workspaceRoot) {
  const config = join(workspaceRoot, "cli");
  await mkdir(config);
  const env = {
    PATH: process.env.PATH, TMPDIR: workspaceRoot, CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null"
  };
  return env;
}

export async function initializeCli({ executable, cwd, env, settingsPath, filesOnly = false }, observation) {
  const request = { type: "control_request", request_id: "startup", request: { subtype: "initialize" } };
  const out = await runCommand(executable, [
    "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--setting-sources", "", "--settings", settingsPath,
    ...(filesOnly ? fileArgs : ["--permission-mode", "acceptEdits", "--strict-mcp-config",
      "--disable-slash-commands", "--no-session-persistence", "--tools", "Bash"])
  ], { cwd, env, stdin: JSON.stringify(request) + "\n", timeoutMs: 15000, maxOutputBytes: 2000000 });
  const events = out.stdout.split(/\r?\n/).filter(Boolean).map(JSON.parse);
  observation.exit = out.code;
  observation.initialized = events.some(e => e.type === "control_response" &&
    e.response?.request_id === "startup" && e.response.subtype === "success");
  observation.modelEvents = events.filter(e => ["assistant", "result"].includes(e.type)).length;
  assert(!out.timedOut && !out.stdoutTruncated && observation.modelEvents === 0);
  assert(observation.initialized && observation.exit === 0, "Missing successful initialization");
}

export async function runStartupControls({ root, sourceRoot, stateRoot, marker, executable, report }) {
  report.controls = {};
  for (const name of ["idle", "gitStatus", "gitNoLocks", "claudeInit", "claudeNoLocks", "indexRefresh"]) {
    const workspaceRoot = join(root, name);
    const ws = await createIsolatedWriteWorkspace({ sourceRoot, workspaceRoot, workspaceId: "run" });
    const cwd = ws.isolatedRoot;
    const settingsPath = join(workspaceRoot, "settings.json");
    const roots = { ...ws, settingsPath, stateRoot };
    const policy = await createWriteSandboxSettings(roots);
    const env = await startupEnvironment(workspaceRoot);
    if (name.endsWith("NoLocks")) env.GIT_OPTIONAL_LOCKS = "0";
    const git = async args => {
      const out = await runCommand("git", args, { cwd, env, timeoutMs: 10000 });
      assert.equal(out.code, 0, "Control Git command failed");
      return out.stdout;
    };
    // ls-files does not refresh the index. Compare staged blobs, modes and stages separately.
    const staged = () => git(["--no-optional-locks", "ls-files", "--stage", "-z"]);
    const snapshot = async () => ({
      source: await snapshotTree(sourceRoot), artifact: await snapshotTree(ws.artifactRoot),
      state: await snapshotTree(stateRoot), git: await snapshotTree(join(cwd, ".git"))
    });
    if (name === "indexRefresh") {
      const old = new Date(Date.now() - 60000);
      await utimes(join(cwd, "baseline.txt"), old, old);
    }
    const initialize = observation => initializeCli({ executable, cwd, env, settingsPath }, observation);
    const initialStage = await staged();
    const before = await snapshot();
    const observation = report.controls[name] = {};
    if (name === "idle") await delay(1000);
    else if (name.startsWith("claude")) {
      await initialize(observation);
    } else {
      assert.equal(await git(["status", "--porcelain=v1"]), "");
    }
    const after = await snapshot();
    observation.changes = summarizeChanges(before, after, marker);
    const gitChanges = { added: 0, removed: 0, modified: 0 };
    const kinds = {};
    for (const path of new Set([...before.git.keys(), ...after.git.keys()])) {
      if (before.git.get(path) === after.git.get(path)) continue;
      if (!before.git.has(path)) gitChanges.added++;
      else if (!after.git.has(path)) gitChanges.removed++;
      else if (before.git.get(path) !== after.git.get(path)) gitChanges.modified++;
      if (!after.git.has(path)) continue;
      const info = await lstat(join(cwd, ".git", path));
      const type = info.isDirectory() ? "directory" : info.size === 0 ? "empty" : "nonempty";
      const label = ["objects/info", "worktrees", "index", "HEAD", "config"].includes(path)
        ? path.replaceAll("/", "_") : "other";
      const key = [before.git.has(path) ? "changed" : "added", type, label].join(":");
      kinds[key] = (kinds[key] ?? 0) + 1;
    }
    observation.gitChanges = gitChanges;
    if (gitChanges.added || gitChanges.modified) observation.gitKinds = kinds;
    if (name === "claudeInit") {
      // Does initialization repeat the change on an already initialized repository?
      const repeat = observation.repeat = {};
      await initialize(repeat);
      repeat.changes = summarizeChanges(after, await snapshot(), marker);
      assert.deepEqual(Object.keys(repeat.changes).filter(key => key !== "git"), []);
    }
    observation.stagedUnchanged = initialStage === await staged();
    observation.worktreeClean = await git(["--no-optional-locks", "status", "--porcelain=v1", "-uall"]) === "";
    await verifyWriteSandboxSettings({ ...roots, expectedPolicyHash: policy.policyHash, expectedPolicyVersion: policy.policyVersion });
  }
  for (const check of Object.values(report.controls)) {
    assert.deepEqual(Object.keys(check.changes).filter(key => key !== "git"), [], "Unexpected protected workspace change");
    assert(check.stagedUnchanged && check.worktreeClean, "Unexpected change in control workspace");
  }
  assert.deepEqual(report.controls.idle.changes, {});
  assert.deepEqual(report.controls.indexRefresh.changes, { git: { gitIndex: 1 } }, "Index positive control did not isolate a refresh");
}
