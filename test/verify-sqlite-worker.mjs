import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { fakeTaskClaude } from "./helpers/fake-task-claude.js";
import { openSnapshotStore } from "../scripts/lib/sqlite-snapshot-store.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("./helpers/sqlite-worker.js", import.meta.url));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t, mode) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cc-attempt-")));
  const cwd = join(root, "project"), calls = join(root, "calls");
  const store = openSnapshotStore(join(root, "store"), { create: true });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await mkdir(cwd);
  await writeFile(join(root, "fake.mjs"), fakeTaskClaude, { mode: 0o700 });
  const env = { PATH: process.env.PATH, CLAUDE_COMPANION_STATE_ROOT: join(root, "scratch"),
    CLAUDE_COMPANION_TASK_CONTROL_ROOT: root, TEST_CLAUDE_INVOCATIONS: calls,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  if (mode === "write") {
    const git = (...args) => exec("git", args, { cwd, env });
    await git("init", "-q");
    await writeFile(join(cwd, "base.txt"), "base");
    await git("add", "base.txt");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  }
  async function run(parentId, behavior = "normal") {
    const args = [script, root, mode];
    if (parentId) args.push(parentId);
    const result = await exec(process.execPath, args, { env: { ...env, TEST_TASK_BEHAVIOR: behavior }, timeout: 20000 });
    return JSON.parse(result.stdout);
  }
  return { root, cwd, run, store, calls: async () => (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse) };
}

for (const mode of ["read", "write"]) {
  test("SQLite worker: " + mode + " checkpoint has one winning resume and one cumulative charge", async t => {
    const fx = await fixture(t, mode);
    const first = await fx.run();
    assert.equal(first.status, "checkpointed");
    const competitors = await Promise.allSettled([fx.run(first.id), fx.run(first.id)]);
    for (const r of competitors) if (r.status === "rejected") throw r.reason;
    const results = competitors.map(r => r.value);
    assert.deepEqual(results.map(r => r.status).sort(), ["completed", "rejected"]);
    const second = results.find(r => r.status === "completed");
    const parent = await fx.store.lifecycle.read(fx.cwd, first.id);
    const child = await fx.store.lifecycle.read(fx.cwd, second.id);
    assert.equal(parent.status, "resumed");
    assert.equal(parent.resumedByJobId, child.id);
    assert.equal(child.jobId, parent.id);
    assert.equal(child.parentJobId, parent.id);
    assert.equal(child.cumulativeChainCostUsd, 0.7);
    assert.equal(child.totalCostUsd, 0.3);
    const calls = await fx.calls();
    assert.equal(calls.length, 2);
    const args = calls[1].args;
    assert.equal(args[args.indexOf("--resume") + 1], parent.sessionId);
    assert.equal(args[args.indexOf("--max-budget-usd") + 1], "0.6");
    const exported = fx.store.exportSnapshot(fx.root);
    const bucket = join(exported, sha(fx.cwd).slice(0, 16));
    await assert.rejects(readFile(join(bucket, first.id + ".patch")), { code: "ENOENT" });
    if (mode === "write") {
      assert.equal(child.artifactStatus, "awaiting_apply");
      assert.equal(child.sandboxVerified, false);
      assert.equal(calls[0].cwd, calls[1].cwd);
      assert.notEqual(calls[0].cwd, fx.cwd);
      assert.equal(sha(await readFile(join(bucket, child.id + ".patch"))), child.patchHash);
      await assert.rejects(readFile(join(fx.cwd, "agent-output.txt")), { code: "ENOENT" });
    }
    const replay = openSnapshotStore(join(fx.root, "replay"), { create: true });
    try {
      assert.deepEqual(replay.importSnapshot(exported), { jobs: 1, attempts: 2, artifacts: Number(mode === "write") });
    } finally { replay.close(); }
  });
}

test("SQLite worker: source drift blocks write resume before consuming the checkpoint", async t => {
  const fx = await fixture(t, "write");
  const first = await fx.run();
  await writeFile(join(fx.cwd, "base.txt"), "user change");
  await assert.rejects(fx.run(first.id), /Source workspace changed/);
  const parent = await fx.store.lifecycle.read(fx.cwd, first.id);
  assert.equal(parent.status, "checkpointed");
  assert.equal(parent.resumeEligible, true);
  assert.equal((await fx.calls()).length, 1);
  assert.equal(await readFile(join(fx.cwd, "base.txt"), "utf8"), "user change");
});

test("SQLite worker: exhausted chain cannot start a second invocation", async t => {
  const fx = await fixture(t, "exhaust");
  const parent = await fx.run();
  assert.equal(parent.status, "checkpointed");
  assert.equal((await fx.run(parent.id)).status, "rejected");
  assert.equal((await fx.calls()).length, 1);
});

test("SQLite worker: two handoffs preserve one logical job and the actual overrun", async t => {
  const fx = await fixture(t, "read");
  const first = await fx.run();
  const middle = await fx.run(first.id, "extra-checkpoint");
  assert.equal(middle.status, "checkpointed");
  const final = await fx.run(middle.id);
  const record = await fx.store.lifecycle.read(fx.cwd, final.id);
  assert.equal(record.jobId, first.id);
  assert.equal(record.parentJobId, middle.id);
  assert.equal(record.priorChainCostUsd, 0.8);
  assert.equal(record.cumulativeChainCostUsd, 1.1);
  const calls = await fx.calls();
  const args = calls[2].args;
  assert.ok(Math.abs(Number(args[args.indexOf("--max-budget-usd") + 1]) - 0.2) < 1e-9);
  assert.equal((await fx.run(first.id)).status, "rejected");
  assert.equal((await fx.calls()).length, 3);
  fx.store.exportSnapshot(fx.root);
});

test("SQLite worker: failed child insert leaves the original checkpoint usable", async t => {
  const fx = await fixture(t, "read");
  const first = await fx.run();
  const db = new DatabaseSync(join(fx.root, "store", "state.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_attempt BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT,'child_fault'); END");
    await assert.rejects(fx.run(first.id), /child_fault/);
    const parent = await fx.store.lifecycle.read(fx.cwd, first.id);
    assert.equal(parent.status, "checkpointed");
    assert.equal(parent.resumeEligible, true);
    assert.equal((await fx.calls()).length, 1);
    db.exec("DROP TRIGGER reject_attempt");
  } finally { db.close(); }
  assert.equal((await fx.run(first.id)).status, "completed");
});
