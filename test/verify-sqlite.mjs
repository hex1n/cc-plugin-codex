// Offline storage feasibility gate only. Never resolve the plugin's data directory.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { planLegacyImport } from "../scripts/lib/legacy-import-plan.mjs";

const exec = promisify(execFile);
const patchHash = createHash("sha256").update("synthetic patch").digest("hex");
const schema = `
  CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;
  CREATE TABLE attempts (
    legacy_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
    state TEXT NOT NULL, cost REAL CHECK(cost >= 0)
  ) STRICT;
  CREATE UNIQUE INDEX one_active ON attempts(job_id)
    WHERE state IN ('starting','running','cancelling');
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, producer TEXT NOT NULL REFERENCES attempts(legacy_id),
    patch_hash TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version = 1;
`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cc-sqlite-probe-"));
  let db;
  t.after(async () => {
    try { db?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  const path = join(dir, "probe.sqlite");
  db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;");
  assert.equal(db.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
  db.exec(schema);
  return { db, path };
}

test("SQLite: preserve legacy IDs, per-attempt charges and artifact identity", async t => {
  const { db } = await fixture(t);
  const parent = { cwd: "fixture", id: "first", status: "resumed", resumedByJobId: "second", totalCostUsd: 0.2 };
  const child = { cwd: "fixture", id: "second", status: "completed", parentJobId: "first", totalCostUsd: 0.5,
    cumulativeChainCostUsd: 0.7, write: true, artifactStatus: "awaiting_apply", patchHash };
  const plan = planLegacyImport([child, parent]);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.jobs, [{ id: "first", cwd: "fixture", status: "completed", cost: 0.7 }]);
  db.exec("BEGIN IMMEDIATE");
  for (const job of plan.jobs) db.prepare("INSERT INTO jobs VALUES (?, ?)").run(job.id, job.status);
  const insert = db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?)");
  for (const a of plan.attempts) insert.run(a.legacyId, a.jobId, a.status, a.cost);
  for (const a of plan.artifacts) db.prepare("INSERT INTO artifacts VALUES (?, ?, ?)").run(a.id, a.producer, a.patchHash);
  db.exec("COMMIT");
  assert.deepEqual(db.prepare("SELECT legacy_id FROM attempts ORDER BY rowid").all()
    .map(row => row.legacy_id), [parent.id, child.id]);
  assert.equal(db.prepare("SELECT SUM(cost) AS total FROM attempts").get().total, child.cumulativeChainCostUsd);
  assert.equal(db.prepare("SELECT patch_hash FROM artifacts WHERE producer=?").get(child.id).patch_hash, patchHash);
  assert.throws(() => insert.run("unknown", "missing", "running", null), /FOREIGN KEY/);
  assert.throws(() => insert.run(child.id, parent.id, "completed", 0.5), /UNIQUE/);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});

test("Import preflight blocks ambiguous chains without returning a partial plan", () => {
  const a = { cwd: "fixture", id: "a", status: "resumed", resumedByJobId: "b", totalCostUsd: 1 };
  const b = { cwd: "fixture", id: "b", status: "completed", parentJobId: "a", totalCostUsd: 2 };
  for (const [reason, input] of [
    ["unconfirmed_parent", [b]],
    ["unconfirmed_parent", [a, b, { ...b, id: "fork" }]],
    ["unconfirmed_child", [a, { ...b, cwd: "other" }]],
    ["duplicate_id", [a, b, b]],
    ["cyclic_chain", [{ ...a, parentJobId: "b" }, { ...b, status: "resumed", resumedByJobId: "a" }]],
    ["not_quiescent", [a, { ...b, status: "running" }]],
    ["requires_recovery", [a, { ...b, recoveryRequired: true }]],
    ["cost_mismatch", [a, { ...b, cumulativeChainCostUsd: 4 }]],
    ["missing_patch_hash", [a, { ...b, write: true, artifactStatus: "awaiting_apply" }]]
  ]) {
    const plan = planLegacyImport(input);
    assert.ok(plan.blockers.some(issue => issue.reason === reason), reason);
    assert.deepEqual(Object.keys(plan), ["blockers"]);
  }
  assert.equal(planLegacyImport([a, { ...b, totalCostUsd: null }]).jobs[0].cost, null);
});

test("SQLite: process exit rolls back incomplete import and schema revision", async t => {
  const { db, path } = await fixture(t);
  db.exec("INSERT INTO jobs VALUES ('existing','completed')");
  const crash = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE; INSERT INTO jobs VALUES ('partial','starting'); PRAGMA user_version=2;");
    process.exit(42);
  `;
  await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", crash, path],
    { timeout: 10000 }), { code: 42 });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  assert.deepEqual(db.prepare("SELECT id FROM jobs").all().map(row => row.id), ["existing"]);
  db.exec("BEGIN IMMEDIATE; ROLLBACK");
});

test("SQLite: independent writers cannot both resume the same job", async t => {
  const { db, path } = await fixture(t);
  db.exec("INSERT INTO jobs VALUES ('job','checkpointed')");
  const claim = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    const { changes } = db.prepare("UPDATE jobs SET state='running' WHERE id='job' AND state='checkpointed'").run();
    if (changes) db.prepare("INSERT INTO attempts VALUES (?, 'job', 'starting', NULL)").run(process.argv[2]);
    db.exec("COMMIT");
    db.close();
    console.log(changes);
  `;
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
    exec(process.execPath, ["--input-type=module", "-e", claim, path, String(i)], { timeout: 10000 })));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  assert.deepEqual(results.map(r => r.value.stdout.trim()).sort(), ["0","0","0","0","0","0","0","1"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attempts").get().n, 1);
  assert.throws(() => db.exec("INSERT INTO attempts VALUES ('duplicate','job','running',NULL)"), /UNIQUE/);
});
