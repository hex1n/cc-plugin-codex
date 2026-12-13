import assert from "node:assert/strict";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { snapshotTree, summarizeChanges } from "./qualification-result.js";

// Observed on first initialization of the pinned macOS 2.1.346 synthetic clone.
// Only the startup phase may add these exact empty directories.
const startupDirs = ["branches", "glab-cli", "objects/info/commit-graphs", "remotes", "worktrees"];

export async function captureStartup(roots) {
  const { isolatedRoot: cwd, sourceRoot, stateRoot, artifactRoot } = roots;
  const git = join(cwd, ".git");
  const modes = [];
  for (const path of [sourceRoot, stateRoot, artifactRoot, cwd, git, join(git, "objects/info")]) {
    const info = await lstat(path);
    assert(info.isDirectory(), "Unexpected startup root type");
    modes.push(info.mode);
  }
  const protectedTrees = {
    source: await snapshotTree(sourceRoot), state: await snapshotTree(stateRoot),
    artifact: await snapshotTree(artifactRoot), git: await snapshotTree(git)
  };
  const worktree = new Map([...await snapshotTree(cwd)].filter(([p]) => p !== ".git" && !p.startsWith(".git/")));
  return { protectedTrees, worktree, modes };
}

export async function prepareBaseline({ roots, marker, initialize, verify, report }) {
  const initial = await captureStartup(roots);
  const phase = report.startup = { verified: false, first: {}, repeat: {} };
  let previous = initial;
  for (const step of ["first", "repeat"]) {
    const observation = phase[step];
    await initialize(observation);
    await verify();
    const current = await captureStartup(roots);
    const before = { ...previous.protectedTrees, worktree: previous.worktree };
    const after = { ...current.protectedTrees, worktree: current.worktree };
    observation.changes = summarizeChanges(before, after, marker);
    assert.deepEqual(current.modes, initial.modes, "Startup changed directory permissions");
    if (step === "first") {
      const git = new Map(after.git);
      for (const path of startupDirs) {
        assert(!before.git.has(path) && git.delete(path), "Unexpected initialization directory set");
        const dir = join(roots.isolatedRoot, ".git", path);
        const info = await lstat(dir);
        assert(info.isDirectory() && !(info.mode & 0o022), "Unsafe initialization directory");
        assert.equal((await readdir(dir)).length, 0, "Initialization directory is not empty");
      }
      // Only the size of this parent can change; its mode was checked above.
      git.set("objects/info", before.git.get("objects/info"));
      assert.deepEqual(summarizeChanges(before, { ...after, git }, marker), {}, "Unexpected initialization change");
    } else {
      assert.deepEqual(observation.changes, {}, "Initialization did not stabilize");
    }
    previous = current;
  }
  phase.verified = true;
  return previous;
}
