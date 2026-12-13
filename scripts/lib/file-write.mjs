import { createHash } from "node:crypto";

export const FILE_MODE = "files-v1";
export const FILE_CAPABILITY = "isolated-write-files-v1";
const tools = ["Read", "Write"];
export const fileArgs = Object.freeze([
  "--permission-mode", "acceptEdits", "--restricted", "--permission-prompts", "none",
  "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
  "--tools", tools.join(",")
]);
export const fileContractHash = createHash("sha256").update(JSON.stringify([FILE_MODE, fileArgs])).digest("hex");

export function createFileValidator() {
  let ready = false;
  const reject = () => {
    throw Object.assign(new Error("File-only tool contract not verified"), { errorKind: "file_contract_invalid" });
  };
  return {
    observe(event) {
      if (event?.type === "system" && event.subtype === "init") {
        const names = event.tools;
        if (ready || !Array.isArray(names) || names.length !== tools.length ||
            !tools.every(tool => names.includes(tool)) ||
            !Array.isArray(event.mcp_servers) || event.mcp_servers.length ||
            event.permissionMode !== "acceptEdits") reject();
        ready = true;
        return true;
      }
      if (event?.type === "assistant" || event?.type === "result") {
        if (!ready) reject();
        for (const part of event.message?.content ?? []) {
          if (part.type === "tool_use" && !tools.includes(part.name)) reject();
        }
      }
      return false;
    },
    assertReady() { if (!ready) reject(); }
  };
}
