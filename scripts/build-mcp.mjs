#!/usr/bin/env node

import { build } from "esbuild";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "mcp", "source", "server.mjs");
const outputDirectory = resolve(root, "mcp", "dist");
const output = resolve(outputDirectory, "server.mjs");
const legalOutput = `${output}.LEGAL.txt`;
const thirdPartyOutput = resolve(outputDirectory, "THIRD_PARTY_LICENSES.txt");
const checkOnly = process.argv.includes("--check");

async function buildBundle(directory) {
  const plugin = JSON.parse(await readFile(resolve(root, ".codex-plugin", "plugin.json"), "utf8"));
  const outfile = resolve(directory, "server.mjs");
  const result = await build({
    absWorkingDir: root,
    entryPoints: [source],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    external: ["#app/*"],
    legalComments: "external",
    metafile: true,
    define: {
      __CC_PLUGIN_VERSION__: JSON.stringify(plugin.version)
    },
    logLevel: checkOnly ? "silent" : "info"
  });
  const bundledSource = await readFile(outfile, "utf8");
  await writeFile(outfile, bundledSource.replace(/[ \t]+$/gm, ""), "utf8");
  const licenses = await bundledLicenses(result.metafile.inputs);
  const thirdPartyLicenses = resolve(directory, "THIRD_PARTY_LICENSES.txt");
  await writeFile(thirdPartyLicenses, renderLicenses(licenses), "utf8");
  return { output: outfile, legalOutput: `${outfile}.LEGAL.txt`, thirdPartyOutput: thirdPartyLicenses };
}

async function bundledLicenses(inputs) {
  const packageRoots = new Map();
  for (const input of Object.keys(inputs)) {
    const normalized = input.replaceAll("\\", "/");
    const marker = "node_modules/";
    const markerIndex = normalized.lastIndexOf(marker);
    if (markerIndex < 0) continue;
    const prefix = normalized.slice(0, markerIndex + marker.length);
    const parts = normalized.slice(markerIndex + marker.length).split("/");
    const packageName = parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    packageRoots.set(packageName, resolve(root, prefix, packageName));
  }
  const licenses = [];
  for (const [packageName, packageRoot] of [...packageRoots].sort(([left], [right]) => left.localeCompare(right))) {
    const metadata = JSON.parse(await readFile(resolve(packageRoot, "package.json"), "utf8"));
    const licenseFile = (await readdir(packageRoot)).find(name => /^licen[cs]e(?:[._-].*)?$/i.test(name));
    if (!licenseFile) throw new Error(`Bundled dependency ${packageName} has no license file`);
    licenses.push({
      name: metadata.name,
      version: metadata.version,
      declaredLicense: metadata.license,
      text: await readFile(resolve(packageRoot, licenseFile), "utf8")
    });
  }
  return licenses;
}

function renderLicenses(licenses) {
  const sections = licenses.map(license => [
    "=".repeat(80),
    `Package: ${license.name}@${license.version}`,
    `Declared license: ${license.declaredLicense}`,
    "=".repeat(80),
    license.text.trimEnd()
  ].join("\n"));
  return [
    "THIRD-PARTY SOFTWARE LICENSES",
    "",
    "This file is generated from every npm package included in mcp/dist/server.mjs.",
    "",
    ...sections,
    ""
  ].join("\n");
}

async function assertSame(actual, expected, label) {
  let actualContent;
  try {
    actualContent = await readFile(actual);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${label} is missing; run npm run build:mcp`);
    throw error;
  }
  const expectedContent = await readFile(expected);
  if (!actualContent.equals(expectedContent)) throw new Error(`${label} is stale; run npm run build:mcp`);
}

if (checkOnly) {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cc-plugin-codex-mcp-build-"));
  try {
    const generated = await buildBundle(temporaryDirectory);
    await assertSame(output, generated.output, "mcp/dist/server.mjs");
    await assertSame(legalOutput, generated.legalOutput, "mcp/dist/server.mjs.LEGAL.txt");
    await assertSame(thirdPartyOutput, generated.thirdPartyOutput, "mcp/dist/THIRD_PARTY_LICENSES.txt");
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
} else {
  await mkdir(outputDirectory, { recursive: true });
  await buildBundle(outputDirectory);
}
