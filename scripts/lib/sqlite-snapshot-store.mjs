// Explicit snapshot and lifecycle adapter. No default path or runtime selection.
import { createLifecyclePort } from "./lifecycle-port.mjs";
import { bindWorkerAttempts } from "./sqlite-worker-attempts.mjs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planLegacyImport } from "./legacy-import-plan.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const workspaceKey = cwd => sha(cwd).slice(0, 16);
const version = 1;
const schema = `
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY, cwd TEXT NOT NULL, state TEXT NOT NULL, cost REAL CHECK(cost >= 0)
  ) STRICT;
  CREATE TABLE attempts (
    legacy_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
    state TEXT NOT NULL, cost REAL CHECK(cost >= 0),
    payload BLOB NOT NULL, digest TEXT NOT NULL, files_digest TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX one_active ON attempts(job_id)
    WHERE state IN ('starting','running','cancelling');
  CREATE TABLE files (
    producer TEXT NOT NULL REFERENCES attempts(legacy_id),
    suffix TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(producer, suffix)
  ) STRICT;
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, producer TEXT NOT NULL UNIQUE REFERENCES attempts(legacy_id),
    patch_hash TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version = ${version};
`;

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

function validate(records) {
  const plan = planLegacyImport(records);
  if (plan.blockers.length) {
    throw Object.assign(new Error("Legacy snapshot blocked: " + plan.blockers[0].reason), { blockers: plan.blockers });
  }
  return plan;
}

const idPattern = /^[a-zA-Z0-9_-]+$/;
const suffixes = new Set(["patch", "stdout.log", "stderr.log", "events.jsonl"]);

function fileDigests(files) {
  const groups = new Map();
  for (const { producer, suffix, digest } of files) {
    if (!groups.has(producer)) groups.set(producer, []);
    groups.get(producer).push(suffix + ":" + digest);
  }
  return id => sha(JSON.stringify((groups.get(id) ?? []).sort()));
}

function readSnapshot(source) {
  check(lstatSync(source).isDirectory(), "Expected snapshot directory");
  const payloads = new Map(), files = [], records = [];
  for (const bucket of readdirSync(source, { withFileTypes: true })) {
    check(bucket.isDirectory() && /^[a-f0-9]{16}$/.test(bucket.name), "Unknown workspace entry");
    const dir = join(source, bucket.name);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const [id, ...parts] = entry.name.split(".");
      const suffix = parts.join(".");
      check(entry.isFile() && idPattern.test(id) && (suffix === "json" || suffixes.has(suffix)),
        "Unexpected snapshot entry: quiesce writers and resolve pending requests");
      const bytes = readFileSync(join(dir, entry.name));
      if (suffix === "json") {
        const record = JSON.parse(bytes.toString("utf8"));
        check(record.id === id && workspaceKey(record.cwd) === bucket.name, "Legacy identity mismatch");
        records.push(record);
        payloads.set(id, bytes);
      } else {
        files.push({ id, suffix, bucket: bucket.name, bytes, digest: sha(bytes) });
      }
    }
  }
  check(records.length > 0, "Empty snapshot");
  const plan = validate(records);
  const byId = new Map(records.map(record => [record.id, record]));
  const patches = new Set();
  for (const file of files) {
    const record = byId.get(file.id);
    check(record && workspaceKey(record.cwd) === file.bucket, "Orphan sidecar");
    if (file.suffix === "patch") {
      check(file.digest === record.patchHash, "Patch hash mismatch");
      patches.add(file.id);
    }
  }
  for (const artifact of plan.artifacts) check(patches.has(artifact.producer), "Missing pending patch");
  return { plan, payloads, files };
}

function transaction(db, operation) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function putBlob(dir, file) {
  const path = join(dir, file.digest);
  try {
    writeFileSync(path, file.bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  check(lstatSync(path).isFile() && sha(readFileSync(path)) === file.digest, "Invalid stored blob");
}

export function openSnapshotStore(root, { create = false } = {}) {
  const path = join(root, "state.sqlite"), blobs = join(root, "blobs");
  if (create) {
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(blobs, { mode: 0o700 });
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } else {
    check(lstatSync(root).isDirectory() && lstatSync(path).isFile() && lstatSync(blobs).isDirectory(),
      "Invalid snapshot store");
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;");
    if (!create) check(db.prepare("PRAGMA user_version").get().user_version === version, "Unsupported schema");
    check(db.prepare("PRAGMA journal_mode=WAL").get().journal_mode === "wal", "WAL unavailable");
    if (create) transaction(db, () => db.exec(schema));
  } catch (error) {
    db.close();
    throw error;
  }

  function importSnapshot(source) {
    const { plan, payloads, files } = readSnapshot(source);
    const digestFor = fileDigests(files.map(f => ({ ...f, producer: f.id })));
    // Immutable data first. A crash may leave unreferenced blobs, never a
    // committed row pointing at a blob that was not copied.
    for (const file of files) putBlob(blobs, file);
    return transaction(db, () => {
      const job = db.prepare("INSERT INTO jobs VALUES (?,?,?,?)");
      const attempt = db.prepare("INSERT INTO attempts VALUES (?,?,?,?,?,?,?)");
      const sidecar = db.prepare("INSERT INTO files VALUES (?,?,?)");
      const artifact = db.prepare("INSERT INTO artifacts VALUES (?,?,?)");
      for (const j of plan.jobs) job.run(j.id, j.cwd, j.status, j.cost);
      for (const a of plan.attempts) {
        const bytes = payloads.get(a.legacyId);
        attempt.run(a.legacyId, a.jobId, a.status, a.cost, bytes, sha(bytes), digestFor(a.legacyId));
      }
      for (const f of files) sidecar.run(f.id, f.suffix, f.digest);
      for (const a of plan.artifacts) artifact.run(a.id, a.producer, a.patchHash);
      return { jobs: plan.jobs.length, attempts: plan.attempts.length, artifacts: plan.artifacts.length };
    });
  }

  function exportSnapshot(parent) {
    const { jobs, attempts, artifacts, files } = transaction(db, () => {
      check(db.prepare("PRAGMA integrity_check").get().integrity_check === "ok", "SQLite integrity failure");
      check(!db.prepare("PRAGMA foreign_key_check").get(), "Broken foreign key");
      return {
        jobs: db.prepare("SELECT * FROM jobs").all(),
        attempts: db.prepare("SELECT * FROM attempts").all(),
        artifacts: db.prepare("SELECT * FROM artifacts").all(),
        files: db.prepare("SELECT * FROM files").all()
      };
    });
    const digestFor = fileDigests(files);
    const records = attempts.map(a => {
      check(a.files_digest === digestFor(a.legacy_id), "Sidecar index mismatch");
      check(idPattern.test(a.legacy_id) && sha(a.payload) === a.digest, "Record corruption");
      const record = JSON.parse(Buffer.from(a.payload).toString("utf8"));
      check(record.id === a.legacy_id, "Record ID mismatch");
      return record;
    });
    const plan = validate(records);
    const byJob = new Map(jobs.map(j => [j.id, j]));
    const byAttempt = new Map(attempts.map(a => [a.legacy_id, a]));
    const byArtifact = new Map(artifacts.map(a => [a.id, a]));
    check(jobs.length === plan.jobs.length && artifacts.length === plan.artifacts.length, "Projection count mismatch");
    for (const j of plan.jobs) {
      const row = byJob.get(j.id);
      check(row?.cwd === j.cwd && row.state === j.status && row.cost === j.cost, "Job projection mismatch");
    }
    for (const a of plan.attempts) {
      const row = byAttempt.get(a.legacyId);
      check(row?.job_id === a.jobId && row.state === a.status && row.cost === a.cost, "Attempt projection mismatch");
    }
    for (const a of plan.artifacts) {
      const row = byArtifact.get(a.id);
      check(row?.producer === a.producer && row.patch_hash === a.patchHash, "Artifact projection mismatch");
    }
    // Never overwrite the source or an older backup. Only return a fully
    // validated directory; a failed export is not a cutover candidate.
    const staging = mkdtempSync(join(parent, "legacy-export-"));
    const output = join(staging, "incomplete");
    mkdirSync(output, { mode: 0o700 });
    const dirs = new Map();
    for (const record of records) {
      const dir = join(output, workspaceKey(record.cwd));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      dirs.set(record.id, dir);
      writeFileSync(join(dir, record.id + ".json"), byAttempt.get(record.id).payload, { mode: 0o600, flag: "wx" });
    }
    for (const file of files) {
      check(suffixes.has(file.suffix) && /^[a-f0-9]{64}$/.test(file.digest), "Invalid sidecar identity");
      const path = join(blobs, file.digest);
      check(lstatSync(path).isFile(), "Invalid blob type");
      const bytes = readFileSync(path);
      check(sha(bytes) === file.digest, "Sidecar corruption");
      writeFileSync(join(dirs.get(file.producer), file.producer + "." + file.suffix), bytes, { mode: 0o600, flag: "wx" });
    }
    readSnapshot(output);
    const ready = join(staging, "verified");
    renameSync(output, ready);
    return ready;
  }

  function lookup(cwd, id) {
    const row = db.prepare(`SELECT a.*, j.state AS job_state, j.cost AS job_cost
      FROM attempts a JOIN jobs j ON a.job_id=j.id
      WHERE j.cwd=? AND a.legacy_id=?`).get(cwd, id);
    if (!row) throw Object.assign(new Error("Unknown attempt"), { code: "ENOENT" });
    check(sha(row.payload) === row.digest, "Record corruption");
    const record = JSON.parse(Buffer.from(row.payload).toString("utf8"));
    check(record.id === id && record.cwd === cwd && record.status === row.state, "Attempt projection mismatch");
    return { record, row };
  }

  const lifecycle = createLifecyclePort({
    insert(record) {
      const bytes = Buffer.from(JSON.stringify(record));
      transaction(db, () => {
        db.prepare("INSERT INTO jobs VALUES (?,?,?,NULL)").run(record.id, record.cwd, record.status);
        db.prepare("INSERT INTO attempts VALUES (?,?,?,NULL,?,?,?)")
          .run(record.id, record.id, record.status, bytes, sha(bytes), sha("[]"));
      });
    },
    read(cwd, id) { return lookup(cwd, id).record; },
    mutate(cwd, id, decide) {
      return transaction(db, () => {
        const { record, row } = lookup(cwd, id);
        check(row.job_id === id && row.job_state === row.state && row.job_cost === row.cost,
          "Unsupported or inconsistent job projection");
        const outcome = decide(record);
        if (!outcome.applied) return outcome;
        const next = outcome.record, bytes = Buffer.from(JSON.stringify(next));
        const cost = next.totalCostUsd ?? null;
        const attempt = db.prepare(`UPDATE attempts SET state=?, cost=?, payload=?, digest=?
          WHERE legacy_id=? AND state=? AND digest=?`);
        check(attempt.run(next.status, cost, bytes, sha(bytes), id, row.state, row.digest).changes === 1,
          "Attempt changed during transition");
        check(db.prepare("UPDATE jobs SET state=?, cost=? WHERE id=? AND state=?")
          .run(next.status, cost, id, row.job_state).changes === 1, "Job changed during transition");
        return outcome;
      });
    }
  });

  const workerPort = jobArtifacts => bindWorkerAttempts({
    db, lookup, sha, fileDigests, jobArtifacts, atomic: operation => transaction(db, operation),
    putBlob: file => putBlob(blobs, file)
  });
  return { importSnapshot, exportSnapshot, lifecycle, workerPort, close: () => db.close() };
}
