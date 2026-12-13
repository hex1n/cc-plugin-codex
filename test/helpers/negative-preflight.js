import { writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

// Only for rejection tests: reach the identity/version checks on bare Linux
// runners. Neither prerequisite may actually run or report success.
export async function prepareNegativePreflight(t, root, env = process.env) {
  if (process.platform !== "linux") return;
  for (const name of ["bwrap", "socat"]) {
    await writeFile(join(root, name), "#!/bin/sh\nexit 1\n", { mode: 0o755, flag: "wx" });
  }
  const original = env.PATH;
  t.after(() => {
    if (original === undefined) delete env.PATH;
    else env.PATH = original;
  });
  env.PATH = [root, original].filter(Boolean).join(delimiter);
}
