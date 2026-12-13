# File-only write qualification

## Qualify another build

1. Independently verify the macOS CLI version and SHA-256. Run
   `node test/verify-sandbox-qualification.mjs --files-check --candidate <version> <sha256>`.
   The probe checks the signature, startup baseline and local permission replay.
   Candidate arguments are test-only, never a runtime override.
2. With separate approval for inference, repeat with `--files-live-once`.
   Record the binary identity, policy, tool contract, isolation and discard results.
   For each active build, add a separate `## macOS <version>` section below
   with the same SHA-256 labels. Keep same-version rebuilds separate.
3. Only after verification, add a separate entry in `config/sandbox-compatibility.json`
   binding platform, version, SHA-256 and backend to `writeMode: "files-v1"`,
   the matching `fileContractHash`, `fileToolsVerified: true`, `enforcementVerified: false`
   and the evidence. A platform/digest pair must be unique. Never replace the
   file-only mode with a shell grant when a check fails.
4. Before release, verify the candidate package as described below. No probe
   edits the manifest. The following results apply only to the recorded build.

## macOS 2.1.346

Status: admitted for the exact macOS binary below, files-v1 only.
The shell enforcement flag stays false so legacy readers reject this record.

- Claude CLI SHA-256: `65f4f3b6c732e4207d2aec33a56242f7d56174de531c76ac7ac5af402dc62136`
- Sandbox policy SHA-256: `cc007477c1a446714e02bca53e9af579d75105cbab2114e1ab0f0586abd3eaf2`
- `files-v1` invocation SHA-256: `8f2c4d0fba2b874ff7820a078090c11e9805afad437889ab2d02c0302074adb1`

The signed CLI reported Read and Write only, acceptEdits and no MCP servers.
Both tests used synthetic standalone clones. The expected five empty Git directories
appeared on initialization; repeat initialization introduced no change.
No protected changes were observed after establishing that baseline.

1. `node test/verify-sandbox-qualification.mjs --files-check` uses loopback
   responses, not paid inference. All nine checks passed: Read and Write in
   the clone, denial of both tools against source, artifact and state markers,
   and denial of a write inside the clone's Git metadata.
2. `node test/verify-sandbox-qualification.mjs --files-live-once` requires
   separate authorization for paid inference. One Sonnet request used
   `claude-sonnet-5-5` for 3 turns, 3,454 ms (3,349 ms API), reported cost
   USD 0.0140409. Read and Write copied a random marker exactly. The single-file
   patch passed Git's apply check and was discarded. No source apply occurred.

### Installed end-to-end check

The candidate was packed with npm, installed from a temporary marketplace,
and compared file by file with the package. Only the disposable MCP service's
environment was adjusted to pin the executable and isolate data paths. Its
launcher, implementation and compatibility manifest were not replaced.

- Preflight: `node test/verify-installed-host-routing.mjs --candidate --files-preflight`.
  The host reported the expected installed root, authenticated CLI, version
  and isolated job storage. No model request is made.
- Paid, opt-in: `node test/verify-installed-host-routing.mjs --candidate --files-live-once`.
  Codex CLI 0.177.3 routed one isolated write through MCP and the detached
  worker to Claude Code 2.1.346. Sonnet resolved to `claude-sonnet-5-5`:
  3 turns, 14,816 tokens, 5,749 ms (4,522 ms API), USD 0.0179546 reported.
  The stream exposed only Read and Write and no MCP servers. Both tools ran
  once. The task reached `completed / awaiting_apply`. The trusted artifact
  matched the random marker, its patch hash matched and Git's apply check
  passed. The host fetched the result and discarded the patch. The source
  remained unchanged; no apply was performed. The temporary install was removed.

The separate negative worker test rejects an extra Bash tool. The broader
shell qualification remains unapproved. No personal plugin cache was upgraded.
Do not reuse these results for other binaries, tools, policies, or platforms.
