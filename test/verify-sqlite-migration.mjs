import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { openSnapshotStore } from "../scripts/lib/sqlite-snapshot-store.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const patch = Buffer.from([0, 255, 1, 2, 3]);
const cwd = "/synthetic/project";
const key = sha(cwd).slice(0, 16);
const base = [
  { id: "parent", status: "resumed", resumedByJobId: "child", totalCostUsd: 0.1 },
  { id: "child", status: "completed", parentJobId: "parent", write: true, totalCostUsd: 0.2,
    cumulativeChainCostUsd: 0.3, artifactStatus: "awaiting_apply", patchHash: sha(patch),
    baselineRecords: [{ path: "说明.md", type: "file" }], futureField: { nested: true } },
  { id: "checkpoint", status: "checkpointed", resumeEligible: true,
    sessionId: "fixture", taskCheckpoint: { summary: "resume here" } }
];

function snapshot(root, records, extras = {}) {
  const source = mkdtempSync(join(root, "snapshot-"));
  const dir = join(source, key);
  mkdirSync(dir);
  for (const row of records) {
    writeFileSync(join(dir, row.id + ".json"), JSON.stringify({ cwd, ...row }, null, 2) + "\n");
  }
  for (const [name, bytes] of Object.entries(extras)) writeFileSync(join(dir, name), bytes);
  return source;
}

function manifest(root) {
  const dir = join(root, key);
  return Object.fromEntries(readdirSync(dir).sort().map(name => [name, sha(readFileSync(join(dir, name)))]));
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "cc-migration-"));
  const target = join(root, "store");
  let store;
  t.after(() => {
    try { store?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const source = snapshot(root, base, {
    "child.patch": patch, "child.stdout.log": "out\n", "child.stderr.log": "",
    "child.events.jsonl": '{"kind":"done"}\n'
  });
  store = openSnapshotStore(target, { create: true });
  return { root, target, source, get store() { return store; },
    reopen() { store.close(); store = openSnapshotStore(target); } };
}

test("migration: byte-exact rollback includes a later SQLite-only batch", t => {
  const fx = fixture(t);
  const backup = manifest(fx.source);
  assert.deepEqual(fx.store.importSnapshot(fx.source), { jobs: 2, attempts: 3, artifacts: 1 });
  fx.reopen();
  const first = fx.store.exportSnapshot(fx.root);
  assert.deepEqual(manifest(first), backup);
  const later = snapshot(fx.root, [{ id: "later", status: "completed", totalCostUsd: null }]);
  fx.store.importSnapshot(later);
  fx.reopen();
  const restored = fx.store.exportSnapshot(fx.root);
  assert.notEqual(restored, first);
  assert.deepEqual(manifest(restored), { ...backup, ...manifest(later) });
  assert.deepEqual(manifest(first), backup);
  assert.deepEqual(manifest(fx.source), backup);
  const replay = openSnapshotStore(join(fx.root, "replay"), { create: true });
  try {
    assert.deepEqual(replay.importSnapshot(restored), { jobs: 3, attempts: 4, artifacts: 1 });
    assert.deepEqual(manifest(replay.exportSnapshot(fx.root)), manifest(restored));
  } finally { replay.close(); }
});

test("migration: later duplicate rolls back every inserted job in the batch", t => {
  const fx = fixture(t);
  fx.store.importSnapshot(fx.source);
  const conflict = snapshot(fx.root, ["aaa", "parent"].map(id => ({ id, status: "completed" })));
  assert.throws(() => fx.store.importSnapshot(conflict), /UNIQUE/);
  fx.reopen();
  assert.deepEqual(manifest(fx.store.exportSnapshot(fx.root)), manifest(fx.source));
});

test("migration: block incomplete, damaged or unsafe sources without changing the store", t => {
  const fx = fixture(t);
  fx.store.importSnapshot(fx.source);
  for (const [records, files, reason] of [
    [base, {}, /Missing pending patch/],
    [base, { "child.patch": "wrong" }, /Patch hash mismatch/],
    [base, { "child.request": "synthetic" }, /Unexpected snapshot/],
    [base, { "orphan.stdout.log": "log" }, /Orphan/],
    [[{ id: "recover", status: "failed", recoveryRequired: true }], {}, /requires_recovery/],
    [[{ id: "live", status: "running" }], {}, /not_quiescent/]
  ]) {
    const source = snapshot(fx.root, records, files);
    const before = manifest(source);
    assert.throws(() => fx.store.importSnapshot(source), reason);
    assert.deepEqual(manifest(source), before);
  }
  assert.deepEqual(manifest(fx.store.exportSnapshot(fx.root)), manifest(fx.source));
});

test("migration: reject corrupted external content before returning a rollback directory", t => {
  const fx = fixture(t);
  fx.store.importSnapshot(fx.source);
  writeFileSync(join(fx.target, "blobs", sha(patch)), "damaged");
  assert.throws(() => fx.store.exportSnapshot(fx.root), /Sidecar corruption/);
  const failed = readdirSync(fx.root).find(name => name.startsWith("legacy-export-"));
  assert.deepEqual(readdirSync(join(fx.root, failed)), ["incomplete"]);
});

test("migration: missing log index blocks export even when foreign keys are intact", t => {
  const fx = fixture(t);
  fx.store.importSnapshot(fx.source);
  const db = new DatabaseSync(join(fx.target, "state.sqlite"));
  try {
    db.exec("DELETE FROM files WHERE suffix='stdout.log'");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally { db.close(); }
  assert.throws(() => fx.store.exportSnapshot(fx.root), /Sidecar index mismatch/);
});

test("migration: reject inconsistent normalized data even if SQLite integrity passes", t => {
  const fx = fixture(t);
  fx.store.importSnapshot(fx.source);
  const db = new DatabaseSync(join(fx.target, "state.sqlite"));
  try { db.exec("UPDATE jobs SET cost=123 WHERE id='parent'"); } finally { db.close(); }
  assert.throws(() => fx.store.exportSnapshot(fx.root), /projection mismatch/);
});

test("migration: interruption before commit preserves prior rows and permits retry", async t => {
  const fx = fixture(t);
  const first = snapshot(fx.root, [{ id: "original", status: "completed" }]);
  fx.store.importSnapshot(first);
  const worker = `
    import { DatabaseSync } from "node:sqlite";
    import { openSnapshotStore } from "${new URL("../scripts/lib/sqlite-snapshot-store.mjs", import.meta.url).href}";
    const store = openSnapshotStore(process.argv[1]);
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === "COMMIT") process.exit(42);
      return exec.call(this, sql);
    };
    store.importSnapshot(process.argv[2]);
  `;
  await assert.rejects(promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", worker, fx.target, fx.source], { timeout: 10000 }), { code: 42 });
  fx.reopen();
  assert.deepEqual(manifest(fx.store.exportSnapshot(fx.root)), manifest(first));
  fx.store.importSnapshot(fx.source);
  assert.deepEqual(manifest(fx.store.exportSnapshot(fx.root)), { ...manifest(first), ...manifest(fx.source) });
});
