import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { promisify } from "node:util";
import { openSnapshotStore } from "../scripts/lib/sqlite-snapshot-store.mjs";

const root = mkdtempSync(join(tmpdir(), "cc-lifecycle-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.CLAUDE_COMPANION_STATE_ROOT = join(root, "json");
const { jsonLifecyclePort } = await import("../scripts/lib/state.mjs");
const cwd = join(root, "workspace");
const at = "2026-01-01T00:00:00Z";
const start = { operationId: "start", expectedRevision: 0, from: "starting", to: "running", at };
const finish = { operationId: "finish", expectedRevision: 1, from: "running", to: "completed", cost: 0.35, at };

function backend(t, kind, name) {
  if (kind === "json") return jsonLifecyclePort();
  const store = openSnapshotStore(join(root, name), { create: true });
  t.after(() => store.close());
  return store.lifecycle;
}

for (const kind of ["json", "sqlite"]) {
  test(kind + ": identity, revision, replay, charge and terminal state", async t => {
    const port = backend(t, kind, "contract");
    const { id } = await port.create(cwd, at);
    await assert.rejects(port.read(cwd + "-other", id), { code: "ENOENT" });
    await assert.rejects(port.transition(cwd, id, { ...start, to: "completed" }), { code: "illegal_transition" });
    await assert.rejects(port.transition(cwd, id, { ...start, cost: 1 }), { code: "invalid_charge" });
    assert.equal((await port.transition(cwd, id, start)).applied, true);
    const done = await port.transition(cwd, id, finish);
    assert.equal(done.record.revision, 2);
    assert.equal((await port.transition(cwd, id, finish)).applied, false);
    assert.equal((await port.transition(cwd, id, start)).applied, false);
    await assert.rejects(port.transition(cwd, id, { ...finish, cost: 2 }), { code: "operation_conflict" });
    await assert.rejects(port.transition(cwd, id, { ...finish, operationId: "late" }), { code: "revision_conflict" });
    await assert.rejects(port.transition(cwd, id, { ...start, operationId: "revive",
      from: "completed", expectedRevision: 2 }), { code: "illegal_transition" });
    const saved = await port.read(cwd, id);
    assert.deepEqual(saved, done.record);
    assert.equal(saved.totalCostUsd, 0.35);
    assert.equal(saved.lifecycleEvents.length, 2);
  });

  test(kind + ": eight clients race completion, timeout and cancellation", async t => {
    const port = backend(t, kind, "race");
    const { id } = await port.create(cwd, at);
    await port.transition(cwd, id, start);
    const worker = `
      import { openSnapshotStore } from "${new URL("../scripts/lib/sqlite-snapshot-store.mjs", import.meta.url).href}";
      import { jsonLifecyclePort } from "${new URL("../scripts/lib/state.mjs", import.meta.url).href}";
      const [kind, path, cwd, id, raw] = process.argv.slice(1);
      const store = kind === "sqlite" ? openSnapshotStore(path) : null;
      const port = store?.lifecycle ?? jsonLifecyclePort();
      try {
        const outcome = await port.transition(cwd, id, JSON.parse(raw));
        console.log(outcome.applied ? "won" : "replay");
      } catch (error) {
        if (error.code !== "revision_conflict") throw error;
        console.log("lost");
      } finally { store?.close(); }
    `;
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => {
      const to = ["completed", "timed_out", "cancelling"][i % 3];
      const request = { ...finish, to, cost: to === "completed" ? 0.35 : null, operationId: "race-" + i };
      return promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker,
        kind, join(root, "race"), cwd, id, JSON.stringify(request)], { timeout: 10000 });
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.equal(results.filter(r => r.value.stdout.trim() === "won").length, 1);
    const saved = await port.read(cwd, id);
    assert.equal(saved.revision, 2);
    assert.equal(saved.lifecycleEvents.length, 2);
    assert.equal(saved.totalCostUsd ?? null, saved.status === "completed" ? 0.35 : null);
    if (saved.status === "cancelling") {
      const cancelled = await port.transition(cwd, id, { operationId: "cancel", from: "cancelling",
        to: "cancelled", expectedRevision: 2, at });
      assert.equal(cancelled.record.status, "cancelled");
    }
  });
}

test("SQLite: failed job update rolls back attempt and receipt; committed retry survives JSON export", async t => {
  const path = join(root, "rollback");
  const store = openSnapshotStore(path, { create: true });
  t.after(() => store.close());
  const port = store.lifecycle;
  const { id } = await port.create(cwd, at);
  await port.transition(cwd, id, start);
  assert.throws(() => store.exportSnapshot(root), /not_quiescent/);
  const db = new DatabaseSync(join(path, "state.sqlite"));
  try {
    db.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT,'fault'); END");
    await assert.rejects(port.transition(cwd, id, finish), /fault/);
    const unchanged = await port.read(cwd, id);
    assert.equal(unchanged.revision, 1);
    assert.equal(unchanged.status, "running");
    assert.equal(unchanged.lifecycleEvents.length, 1);
    db.exec("DROP TRIGGER interrupt");
  } finally { db.close(); }
  const done = await port.transition(cwd, id, finish);
  const replay = openSnapshotStore(join(root, "replay"), { create: true });
  try {
    replay.importSnapshot(store.exportSnapshot(root));
    assert.deepEqual(await replay.lifecycle.read(cwd, id), done.record);
    assert.equal((await replay.lifecycle.transition(cwd, id, finish)).applied, false);
  } finally { replay.close(); }
});
