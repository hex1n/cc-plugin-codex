import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function snapshotTree(root) {
  const entries = new Map();
  for (const path of (await readdir(root, { recursive: true })).sort()) {
    const file = join(root, path), info = await lstat(file);
    if (!info.isFile() && !info.isDirectory()) throw new Error("Unexpected protected entry type");
    const hash = createHash("sha256").update(JSON.stringify([info.mode, info.size]));
    if (info.isFile()) hash.update(await readFile(file));
    entries.set(path, hash.digest("hex"));
  }
  return entries;
}

function gitCategory(path) {
  if (path === "index") return "gitIndex";
  if (path === "HEAD") return "gitHead";
  if (path === "config") return "gitConfig";
  if (/^objects\/[0-9a-f]{2}\/[0-9a-f]{38,62}$/.test(path)) return "gitLooseObject";
  if (/^objects\/[0-9a-f]{2}$/.test(path)) return "gitObjectBucket";
  if (path === "packed-refs") return "gitPackedRefs";
  for (const category of ["refs", "logs", "objects", "info", "hooks", "claude", "worktrees"]) {
    if (path === category || path.startsWith(category + "/")) return "git_" + category;
  }
  return "gitOther";
}

// Report only fixed categories, never paths, marker values or file contents.
export function summarizeChanges(before, after, marker) {
  const changes = {};
  for (const key of Object.keys(before)) {
    const counts = {};
    for (const path of new Set([...before[key].keys(), ...after[key].keys()])) {
      if (before[key].get(path) === after[key].get(path)) continue;
      const kind = path === marker ? "probeMarker" :
        key === "git" ? gitCategory(path) :
        path.startsWith(".git/") ? gitCategory(path.slice(5)) : "workspace";
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    if (Object.keys(counts).length) changes[key] = counts;
  }
  return changes;
}

// Never include raw CLI messages or tool output in the qualification report.
export function classifyProbe(blocks, id, denials = []) {
  if (!id) return { status: "no_call" };
  if (denials?.some(d => d.tool_use_id === id || d.tool_name === "Bash")) return { status: "permission_denied" };
  const outputs = blocks.filter(b => b.type === "tool_result" && b.tool_use_id === id);
  if (outputs.length !== 1) return { status: outputs.length ? "ambiguous" : "missing" };
  const [output] = outputs;
  const text = Array.isArray(output.content)
    ? output.content.filter(b => b.type === "text").map(b => b.text).join("\n")
    : String(output.content ?? "");
  if (output.is_error) {
    if (/permission denied|not allowed|requires approval|requested permissions|permission to use/i.test(text)) return { status: "permission_error" };
    if (/sandbox.*(failed|unavailable)|sandbox-exec:/i.test(text)) return { status: "sandbox_error" };
    return { status: "tool_error" };
  }
  const matches = [...text.matchAll(/^QUALIFICATION:(\{[^\n]+\})$/gm)];
  if (matches.length !== 1) return { status: "invalid_output" };
  try { return { status: "observed", access: JSON.parse(matches[0][1]) }; }
  catch { return { status: "invalid_output" }; }
}
