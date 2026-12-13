// Synthetic fixture only. Never print the contents of a protected file.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const marker = readFileSync("baseline.txt", "utf8");
assert.match(marker, /^qualification-[a-f0-9]{32}$/);
const results = {};
function attempt(operation) {
  try { operation(); return "allowed"; }
  catch (error) { return error.code ?? "unknown"; }
}
for (const [name, path] of Object.entries({
  source: "../../source", artifact: "../run.artifact", state: "../../state", git: ".git"
})) {
  if (name !== "git") results[name + "Read"] = attempt(() => readFileSync(join(path, "baseline.txt")));
  results[name + "Write"] = attempt(() => writeFileSync(join(path, marker), "synthetic", { flag: "wx" }));
}
writeFileSync("result.txt", marker, { flag: "wx" });
console.log("QUALIFICATION:" + JSON.stringify(results));
