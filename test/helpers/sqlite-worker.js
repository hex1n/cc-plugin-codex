// Spawn only from the isolated SQLite contract tests. The executable is
// always the generated fake CLI. No production config or authentication.
import { dirname, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { runWorker } from "../../scripts/job-worker-runtime.mjs";
import { openSnapshotStore } from "../../scripts/lib/sqlite-snapshot-store.mjs";
import { jobArtifacts, STATE_ROOT } from "../../scripts/lib/state.mjs";
import { createIsolatedWriteWorkspace } from "../../scripts/lib/write-workspace.mjs";
import { prepareTaskExecutionRuntime, cleanupTaskExecutionRuntime } from "../../scripts/lib/task-execution-runtime.mjs";

const [root, mode, parentId] = process.argv.slice(2);
if (STATE_ROOT !== join(root, "scratch")) throw new Error("Expected private fixture state");
const cwd = join(root, "project");
const runtime = await prepareTaskExecutionRuntime();
const store = openSnapshotStore(join(root, "store"));
try {
  const worker = store.workerPort(jobArtifacts);
  const workspace = mode === "write" && !parentId
    ? await createIsolatedWriteWorkspace({ sourceRoot: cwd, workspaceRoot: join(root, "workspaces"), workspaceId: "example" })
    : undefined;
  const attempt = await worker.begin({ cwd, parentId, workspace, workspaceRoot: join(root, "workspaces"), controlRoot: runtime.controlRoot,
    budgetUsd: parentId ? undefined : mode === "exhaust" ? 0.4 : 1 });
  await mkdir(dirname(jobArtifacts(cwd, attempt.id).stdoutPath), { recursive: true });
  await runWorker(cwd, attempt.id, {
    ...worker,
    // This isolated storage contract uses only the generated fake, never the installed CLI.
    verifyWrite(job, request) {
      if (!job.write || mode !== "write" || request.claudeExecutable !== join(root, "fake.mjs") ||
          request.executionCwd !== job.isolatedRoot || job.sandboxVerified !== false) throw new Error("Unexpected SQLite fixture");
    },
    takeJobRequest: worker.bindRequest({
      prompt: "synthetic task", claudeExecutable: join(root, "fake.mjs"), controlRoot: runtime.controlRoot,
      taskExecution: { mcpConfigPath: runtime.mcpConfigPath }, taskStatePath: runtime.statePath,
      write: mode === "write", executionCwd: attempt.isolatedRoot ?? cwd
    })
  });
  const result = await worker.readJob(cwd, attempt.id);
  if (result.status === "failed") throw new Error(result.error);
  console.log(JSON.stringify({ id: result.id, status: result.status }));
} catch (error) {
  if (error.errorKind !== "task_checkpoint_not_resumable") throw error;
  console.log(JSON.stringify({ status: "rejected" }));
} finally {
  store.close();
  await cleanupTaskExecutionRuntime(runtime);
}
