import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = await realpath(await mkdtemp(join(tmpdir(), "cc-reliability-")));
after(() => rm(root, { recursive: true, force: true }));
process.env.CLAUDE_COMPANION_STATE_ROOT = join(root, "state");
process.env.CLAUDE_COMPANION_WRITE_ROOT = join(root, "writes");
process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
// A parent Git hook may export paths into a real checkout.
for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT", "GIT_TEMPLATE_DIR"]) delete process.env[key];

const state = await import("../scripts/lib/state.mjs");
const { createIsolatedWriteWorkspace } = await import("../scripts/lib/write-workspace.mjs");
const { finalizeWriteArtifact, applyWriteArtifact } = await import("../scripts/lib/patch-artifact.mjs");
const { assertDescendantInspection, terminateDescendantTree } = await import("../scripts/lib/process.mjs");

async function fixture(name) {
  const cwd = join(root, name);
  await mkdir(cwd);
  return cwd;
}

async function prepare(name, change) {
  const cwd = await fixture(name);
  const git = (...args) => exec("git", args, { cwd });
  await git("init", "-q");
  await writeFile(join(cwd, "old.txt"), "base\n");
  await git("add", "old.txt");
  await git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  await writeFile(join(cwd, "local.txt"), "untracked\n");
  const workspace = await createIsolatedWriteWorkspace({ sourceRoot: cwd, workspaceId: name });
  await change(workspace.isolatedRoot);
  const job = await state.createJob({ cwd, profile: "task", write: true, metadata: workspace });
  return state.saveJob({ ...job, status: "completed", ...await finalizeWriteArtifact(job) });
}

test("INV-01 freezing a write leaves source files and index untouched", async () => {
  const job = await prepare("freeze", dir => writeFile(join(dir, "old.txt"), "new\n"));
  assert.equal(await readFile(join(job.cwd, "old.txt"), "utf8"), "base\n");
  await exec("git", ["diff", "--cached", "--exit-code"], { cwd: job.cwd });
  assert.equal(job.artifactStatus, "awaiting_apply");
});

test("INV-05 confirming unrelated drift must not move an edited rename source", async () => {
  const job = await prepare("rename", dir => rename(join(dir, "old.txt"), join(dir, "new.txt")));
  assert.deepEqual(job.changedPaths, ["new.txt", "old.txt"]);
  const old = join(job.cwd, "old.txt");
  await writeFile(old, "user edit\n");
  const outcome = await applyWriteArtifact({
    workspaceRoot: job.cwd, jobId: job.id, allowContextDrift: true, expectedPatchHash: job.patchHash
  }).then(() => "applied", error => error.errorKind ?? error.message);
  const contents = path => readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  assert.deepEqual([outcome, await contents(old), await contents(join(job.cwd, "new.txt"))],
    ["apply_blocked", "user edit\n", null]);
});

test("INV-05 deleting a baseline untracked file verifies as applied", async () => {
  const job = await prepare("delete", dir => unlink(join(dir, "local.txt")));
  const result = await applyWriteArtifact({ workspaceRoot: job.cwd, jobId: job.id });
  assert.equal(result.artifactStatus, "applied");
  await assert.rejects(readFile(join(job.cwd, "local.txt")), { code: "ENOENT" });
});

test("INV-02 twelve processes cannot enter the same workspace lock concurrently", async () => {
  const cwd = await fixture("lock");
  // Only delay publication in the child. The real filesystem still arbitrates ownership.
  const program = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { setTimeout as wait } from "node:timers/promises";
    const open = fs.open;
    fs.open = async (...args) => {
      const handle = await open(...args);
      if (args[1] === "wx") await wait(60);
      return handle;
    };
    syncBuiltinESMExports();
    const { withWorkspaceLock } = await import("${new URL("../scripts/lib/state.mjs", import.meta.url).href}");
    await withWorkspaceLock(process.cwd(), async () => {
      try { await fs.mkdir("inside"); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        console.log("overlap");
        return;
      }
      try { await wait(80); console.log("exclusive"); }
      finally { await fs.rmdir("inside"); }
    });
  `;
  const results = await Promise.allSettled(Array.from({ length: 12 }, () =>
    exec(process.execPath, ["--input-type=module", "-e", program], { cwd, timeout: 15000 })));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  assert.deepEqual(results.map(r => r.value.stdout.trim()), Array(12).fill("exclusive"));
});

test("INV-07 unavailable process enumeration is not verified tree exit", {
  skip: process.platform === "win32" && "POSIX ps capability"
}, async () => {
  // No grandchildren: exercise the unknown case without risking an orphan.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  const exited = once(child, "exit");
  await once(child, "spawn");
  const path = process.env.PATH;
  try {
    process.env.PATH = await fixture("no-ps");
    assert.throws(assertDescendantInspection, { errorKind: "process_inspection_unavailable" });
    const result = await terminateDescendantTree(child.pid);
    assert.equal(result.verified, false, "ps unavailable: cannot attest to descendant exit");
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test("INV-05 a legacy destination-only manifest still protects the rename source", async () => {
  const job = await prepare("legacy", dir => rename(join(dir, "old.txt"), join(dir, "new.txt")));
  await state.saveJob({ ...job, changedPaths: ["new.txt"] });
  await writeFile(join(job.cwd, "old.txt"), "later\n");
  await assert.rejects(applyWriteArtifact({ workspaceRoot: job.cwd, jobId: job.id,
    allowContextDrift: true, expectedPatchHash: job.patchHash }), { errorKind: "apply_blocked" });
  assert.equal(await readFile(join(job.cwd, "old.txt"), "utf8"), "later\n");
});

test("INV-05 clean rename verifies both endpoints", async () => {
  const job = await prepare("clean", dir => rename(join(dir, "old.txt"), join(dir, "new.txt")));
  const applied = await applyWriteArtifact({ workspaceRoot: job.cwd, jobId: job.id });
  assert.equal(applied.artifactStatus, "applied");
  await assert.rejects(readFile(join(job.cwd, "old.txt")), { code: "ENOENT" });
  assert.equal(await readFile(join(job.cwd, "new.txt"), "utf8"), "base\n");
});

test("INV-02 recover a workspace lock after its owner exits without releasing", async () => {
  const cwd = await fixture("abandoned");
  const program = `
    import { withWorkspaceLock } from "${new URL("../scripts/lib/state.mjs", import.meta.url).href}";
    await withWorkspaceLock(process.cwd(), () => process.exit(0));
  `;
  await exec(process.execPath, ["--input-type=module", "-e", program], { cwd, timeout: 5000 });
  assert.equal(await state.withWorkspaceLock(cwd, () => "recovered"), "recovered");
});

// Intercept only this subprocess's atomic JSON publication. The Git commands,
// lock recovery and filesystem images are real; production has no fault flag.
async function interruptApply(job, stage) {
  const program = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const [workspaceRoot, jobId, stage] = process.argv.slice(1);
    const rename = fs.rename;
    fs.rename = async (src, dest) => {
      if (!dest.endsWith(jobId + ".json")) return rename(src, dest);
      const record = JSON.parse(await fs.readFile(src, "utf8"));
      if (stage === "after-git" && record.artifactStatus === "applied") process.exit(77);
      await rename(src, dest);
      if (record.applyIntent?.stage === stage) process.exit(77);
    };
    syncBuiltinESMExports();
    const { applyWriteArtifact } = await import("${new URL("../scripts/lib/patch-artifact.mjs", import.meta.url).href}");
    await applyWriteArtifact({ workspaceRoot, jobId });
  `;
  await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", program, job.cwd, job.id, stage],
    { timeout: 10000 }), { code: 77 });
  assert.equal((await state.readJob(job.cwd, job.id)).artifactStatus, "applying");
}

for (const [point, expected] of [
  ["prepared", "awaiting_apply"], ["dispatched", "partial_apply"],
  ["after-git", "applied"], ["mixed", "partial_apply"]
]) {
  test("INV-04/08 reconcile interrupted apply: " + point, async () => {
    const { reconcileWorkspaceJobs } = await import("../scripts/lib/job-lifecycle.mjs");
    const { discardWriteArtifact } = await import("../scripts/lib/patch-artifact.mjs");
    const job = await prepare("interrupt-" + point, async dir => {
      await writeFile(join(dir, "old.txt"), "new\n");
      await writeFile(join(dir, "added.txt"), "added\n");
    });
    await interruptApply(job, point === "mixed" ? "after-git" : point);
    const file = join(job.cwd, "old.txt");
    if (point === "mixed") await writeFile(file, "user edit\n");
    const before = await readFile(file, "utf8");
    assert.equal(before, point === "mixed" ? "user edit\n" : point === "after-git" ? "new\n" : "base\n");
    const request = { workspaceRoot: job.cwd, jobId: job.id };
    await assert.rejects(discardWriteArtifact(request), { errorKind: "manual_recovery_required" });
    await assert.rejects(applyWriteArtifact(request), { errorKind: "artifact_unavailable" });
    for (let i = 0; i < 2; i++) {
      const [result] = await reconcileWorkspaceJobs(job.cwd);
      assert.equal(result.artifactStatus, expected);
      assert.equal(await readFile(file, "utf8"), before);
      await exec("git", ["diff", "--cached", "--exit-code"], { cwd: job.cwd });
    }
    const patch = state.jobArtifacts(job.cwd, job.id).patchPath;
    if (expected === "partial_apply") {
      assert.equal((await state.readJob(job.cwd, job.id)).recoveryRequired, true);
      await assert.rejects(discardWriteArtifact(request), { errorKind: "manual_recovery_required" });
      assert.equal((await readFile(patch)).length, job.patchBytes);
    } else if (expected === "applied") {
      await assert.rejects(readFile(patch), { code: "ENOENT" });
      await writeFile(file, "user edit after success\n");
      const retry = await applyWriteArtifact({ ...request, expectedPatchHash: job.patchHash });
      assert.equal(retry.artifactStatus, "applied");
      assert.equal(await readFile(file, "utf8"), "user edit after success\n");
      await assert.rejects(applyWriteArtifact({ ...request, expectedPatchHash: "wrong" }),
        { errorKind: "patch_hash_mismatch" });
    } else {
      assert.equal((await applyWriteArtifact(request)).artifactStatus, "applied");
    }
  });
}
