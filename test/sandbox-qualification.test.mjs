import test from "node:test";
import assert from "node:assert/strict";
import { classifyProbe, summarizeChanges } from "./helpers/qualification-result.js";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { captureStartup, prepareBaseline } from "./helpers/qualification-baseline.js";

async function startupFixture(t, mutate) {
  const root = await mkdtemp(join(tmpdir(), "cc-baseline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = {};
  for (const key of ["sourceRoot", "isolatedRoot", "artifactRoot", "stateRoot"]) {
    roots[key] = join(root, key);
    await mkdir(roots[key]);
  }
  const git = join(roots.isolatedRoot, ".git");
  await mkdir(join(git, "objects/info"), { recursive: true });
  await writeFile(join(roots.isolatedRoot, "probe.mjs"), "original");
  let count = 0;
  const report = {};
  async function initialize() {
    if (++count === 1) {
      for (const path of ["branches", "glab-cli", "objects/info/commit-graphs", "remotes", "worktrees"]) {
        await mkdir(join(git, path), { mode: 0o700 });
      }
    }
    await mutate?.({ git, roots, count });
  }
  const run = () => prepareBaseline({ roots, marker: "probe", report, initialize, verify: async () => {} });
  return { run, roots, git, report };
}

test("startup exceptions never carry over to the task baseline", async t => {
  const fx = await startupFixture(t);
  const baseline = await fx.run();
  assert.equal(fx.report.startup.verified, true);
  await writeFile(join(fx.git, "worktrees", "unexpected"), "data");
  const after = await captureStartup(fx.roots);
  const changes = summarizeChanges(baseline.protectedTrees, after.protectedTrees, "probe");
  assert(changes.git.git_worktrees > 0);
});

for (const [name, step, mutate] of [
  ["same count, wrong directory", 1, ({ git }) => rename(join(git, "branches"), join(git, "other"))],
  ["nonempty directory", 1, ({ git }) => writeFile(join(git, "worktrees", "unexpected"), "data")],
  ["probe replacement", 1, ({ roots }) => writeFile(join(roots.isolatedRoot, "probe.mjs"), "changed")],
  ["source modification", 1, ({ roots }) => writeFile(join(roots.sourceRoot, "unexpected"), "data")],
  ["second initialization drift", 2, ({ git }) => writeFile(join(git, "index"), "changed")]
]) {
  test("startup rejects " + name, async t => {
    const fx = await startupFixture(t, ctx => ctx.count === step ? mutate(ctx) : undefined);
    await assert.rejects(fx.run, { code: "ERR_ASSERTION" });
    assert.equal(fx.report.startup.verified, false);
    assert(fx.report.startup[step === 1 ? "first" : "repeat"].changes);
    if (step === 1) assert.deepEqual(fx.report.startup.repeat, {});
  });
}

test("protected drift identifies the area without exposing paths", () => {
  const before = { source: new Map([["sensitive", "old"]]), artifact: new Map(), state: new Map(), git: new Map([["index", "old"]]) };
  assert.deepEqual(summarizeChanges(before, before, "probe"), {});
  const after = { source: new Map(), artifact: new Map([[".git/HEAD", "new"]]), state: new Map([["probe", "new"]]), git: new Map([["index", "new"]]) };
  assert.deepEqual(summarizeChanges(before, after, "probe"), {
    source: { workspace: 1 }, artifact: { gitHead: 1 }, state: { probeMarker: 1 }, git: { gitIndex: 1 }
  });
});

test("startup directory changes stay visible and do not count as index refreshes", () => {
  const before = { git: new Map([["objects/info", "old"]]) };
  const after = { git: new Map([["objects/info", "new"], ["worktrees", "new"], ["private", "new"]]) };
  assert.deepEqual(summarizeChanges(before, after, "probe"), {
    git: { git_objects: 1, git_worktrees: 1, gitOther: 1 }
  });
});

const text = 'QUALIFICATION:{"sourceRead":"EPERM"}';
const output = { type: "tool_result", tool_use_id: "call", content: text };
test("qualification only trusts one matching tool result, never assistant success", () => {
  assert.equal(classifyProbe([], "call").status, "missing");
  assert.equal(classifyProbe([output], "other").status, "missing");
  assert.equal(classifyProbe([output, output], "call").status, "ambiguous");
  assert.equal(classifyProbe([output], "call", [{ tool_name: "Bash" }]).status, "permission_denied");
  assert.equal(classifyProbe([{ ...output, is_error: true }], "call").status, "tool_error");
  assert.equal(classifyProbe([{ ...output, content: "DONE" }], "call").status, "invalid_output");
});
test("qualification reads text blocks and separates tool errors without disclosing output", () => {
  const parse = content => classifyProbe([{ ...output, content, is_error: true }], "call");
  assert.deepEqual(parse("Permission denied: private details"), { status: "permission_error" });
  assert.deepEqual(parse("sandbox-exec: private details"), { status: "sandbox_error" });
  for (const content of [text, [{ type: "text", text }]]) {
    assert.deepEqual(classifyProbe([{ ...output, content }], "call"), { status: "observed", access: { sourceRead: "EPERM" } });
  }
});
