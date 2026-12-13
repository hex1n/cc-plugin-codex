import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

function run(command, args) { return new Promise((resolveRun, reject) => { const child = spawn(command, args, { cwd: resolve("."), shell: false, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = ""; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8"); child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; }); child.once("error", reject); child.once("close", code => resolveRun({ code, stdout, stderr })); }); }

test("package and plugin versions share one release base", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8")), plugin = JSON.parse(await readFile(".codex-plugin/plugin.json", "utf8"));
  assert.equal(plugin.version.split("+")[0], pkg.version); assert.equal(pkg.license, "Apache-2.0"); assert.equal(pkg.scripts.check, "node scripts/check.mjs");
  assert.equal(pkg.engines.node, ">=20"); assert.equal(pkg.scripts["build:mcp"], "node scripts/build-mcp.mjs"); assert.equal(pkg.scripts["check:mcp-bundle"], "node scripts/build-mcp.mjs --check");
  assert.equal(pkg.scripts["verify:mcp-2026-host"], "node test/verify-installed-host-routing.mjs --require-mcp-2026");
  assert.equal(pkg.scripts["verify:mcp-hosts"], "node scripts/verify-mcp-hosts.mjs");
  assert.deepEqual(pkg.dependencies, { "@modelcontextprotocol/server": "2.0.0", zod: "4.4.3" });
  assert.deepEqual(pkg.devDependencies, { esbuild: "0.28.1" });
  assert.deepEqual(pkg.bin, { "claude-companion-admin": "scripts/claude-admin.mjs" });
  assert(pkg.files.includes("mcp/dist/")); assert(pkg.files.includes("scripts/lib/")); assert(pkg.files.includes("skills/"));
  assert.equal(pkg.imports["#app/*"], "./scripts/lib/*.mjs");
  const check = await run(process.execPath, ["scripts/check.mjs", "--syntax-only"]); assert.equal(check.code, 0, check.stderr);
  const bundle = await run(process.execPath, ["scripts/build-mcp.mjs", "--check"]); assert.equal(bundle.code, 0, bundle.stderr);
});

test("the installed MCP runtime has no bare SDK or Zod imports", async () => {
  const launcher = await readFile("mcp/server.mjs", "utf8");
  const bundle = await readFile("mcp/dist/server.mjs", "utf8");
  assert.match(launcher, /import "\.\/dist\/server\.mjs"/);
  assert.doesNotMatch(bundle, /(?:from\s+|import\s*)["'](?:@modelcontextprotocol\/|zod["'])/);
});

test("registry package contains the runtime allowlist without development trees", async () => {
  const packed = await run(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json"]);
  assert.equal(packed.code, 0, packed.stderr);
  const files = JSON.parse(packed.stdout)[0].files.map(file => file.path);
  for (const entry of ["claude-job-worker", "job-worker-runtime", "claude-job-monitor", "review-diff", "review-evidence-mcp", "task-execution-mcp"]) {
    assert(files.includes(`scripts/${entry}.mjs`), `missing runtime entry: ${entry}`);
  }
  for (const required of ["mcp/server.mjs", "mcp/dist/server.mjs", "mcp/dist/THIRD_PARTY_LICENSES.txt", ".codex-plugin/plugin.json", ".mcp.json"]) assert(files.includes(required), `${required} missing from registry package`);
  for (const prefix of ["node_modules/", "test/", "mcp/source/"]) assert.equal(files.some(file => file.startsWith(prefix)), false, `${prefix} leaked into registry package`);
});

test("CI covers the supported desktop operating systems", async () => {
  const workflow = await readFile(".github/workflows/ci.yml", "utf8");
  for (const os of ["ubuntu-latest", "windows-latest", "macos-latest"]) assert.match(workflow, new RegExp(os));
  assert.match(workflow, /npm ci/); assert.match(workflow, /npm run check/); assert.match(workflow, /--syntax-only/); assert.match(workflow, /node-version:\s*22/);
});

test("release and operations documentation is present", async () => {
  assert.match(await readFile("LICENSE", "utf8"), /Apache License/); assert.match(await readFile("NOTICE", "utf8"), /cc-plugin-codex/); assert.match(await readFile("CHANGELOG.md", "utf8"), /Unreleased/);
  assert.match(await readFile("mcp/dist/server.mjs.LEGAL.txt", "utf8"), /MIT/);
  const thirdParty = await readFile("mcp/dist/THIRD_PARTY_LICENSES.txt", "utf8");
  for (const dependency of ["@modelcontextprotocol/core", "@modelcontextprotocol/server", "zod"]) {
    const metadata = JSON.parse(await readFile(`node_modules/${dependency}/package.json`, "utf8"));
    const license = (await readFile(`node_modules/${dependency}/LICENSE`, "utf8")).trimEnd();
    assert.match(thirdParty, new RegExp(`Package: ${dependency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}@${metadata.version}`));
    assert(thirdParty.includes(license), `${dependency} full license text is missing`);
  }
  const readme = await readFile("README.md", "utf8");
  for (const heading of ["Installation", "Updating", "Configuration", "Prompt contracts", "Security model", "Platform support", "Troubleshooting", "Uninstalling"]) assert.match(readme, new RegExp(`## ${heading}`));
});
