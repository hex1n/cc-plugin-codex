import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pluginPath } from "./paths.mjs";

export async function renderPrompt(name, variables) {
  const template = await readFile(pluginPath("prompts", `${name}.md`), "utf8");
  const required = new Set([...template.matchAll(/{{([A-Z][A-Z0-9_]*)}}/g)].map(match => match[1]));
  for (const key of required) if (!(key in variables)) throw new Error(`Missing prompt variable: ${key}`);
  for (const key of Object.keys(variables)) if (!required.has(key)) throw new Error(`Unknown prompt variable: ${key}`);
  const versionMatch = template.match(/^<!--\s*version:\s*(\d+)\s*-->\s*$/m);
  if (!versionMatch) throw new Error(`Prompt ${name} is missing a numeric version declaration`);
  const version = Number(versionMatch[1]);
  if (!Number.isSafeInteger(version) || version < 1) throw new Error(`Prompt ${name} has an invalid version declaration`);
  const text = template.replace(/{{([A-Z][A-Z0-9_]*)}}/g, (_, key) => String(variables[key]));
  if (/{{[A-Z][A-Z0-9_]*}}/.test(text)) throw new Error(`Prompt ${name} contains unresolved variables`);
  return { name, version, hash: createHash("sha256").update(template).digest("hex"), text };
}

export function delegationBrief({ objective, scope, constraints, acceptance }) {
  // Canonical order for resume checks. Keep user text inside one JSON line.
  const json = JSON.stringify({ objective, scope, constraints, acceptance });
  return {
    text: json.replace(/[<>&]|\{(?=\{)/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
    digest: createHash("sha256").update(json).digest("hex"),
  };
}

export async function withDelegation(rendered, capability, brief) {
  const boundary = await renderPrompt("delegation", {
    CAPABILITY: capability,
    BRIEF: brief?.text ?? "Use the assignment below within these limits.",
  });
  const hash = createHash("sha256").update(boundary.hash).update(rendered.hash).digest("hex");
  return { ...rendered, hash, text: boundary.text + "\n" + rendered.text };
}

export function schemaPath(name) { return pluginPath("schemas", `${name}.schema.json`); }
