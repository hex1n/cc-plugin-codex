# cc-plugin-codex

简体中文 | [English](README.md)

`cc-plugin-codex` 让 Codex 通过 typed MCP 工具，把代码审查和项目任务委托给已登录的 Claude Code CLI。它是 `openai/codex-plugin-cc` 的反向配套插件：Codex 仍然负责编排，Claude Code 则作为本地子进程运行。

本插件随包携带自包含 MCP SDK bundle；安装后，运行入口不会从 `node_modules` 解析 MCP SDK 或 Zod。它要求 Node.js 20 或更高版本、支持插件的 Codex，以及已经完成认证且可以正常运行的 `claude` 命令。

插件提供九个技能：环境诊断、代码审查、方案审查、对抗性审查、任务委托、会话移交、任务状态、结果读取和任务取消。

## Typed MCP 工具

Codex 的唯一正常入口是 `.mcp.json` 声明的本地 stdio MCP server。13 个 typed tools 覆盖只读任务、代码/方案/对抗审查、隔离写任务启动、显式 checkpoint resume、显式 apply/discard、显式 ID 的 job 生命周期、有界 job 列表和只读诊断。MCP server 通过稳定的 `#app/*` contract 调用 application service，不通过 shell，也不会 spawn CLI adapter。Prompt 通过 stdin 传给 Claude，不进入 argv。

Skills 负责发现、路由、客户端轮询和结果展示；MCP 不可用时不会自动切换传输。虽然 MCP 协议定义了 prompts/resources，但当前已验证的 Codex 产品面没有暴露 server prompts，因此 MCP prompts 不是工作流或安全依赖。

方案审查只接受仓库内一个 UTF-8 文件（最大 256 KiB），任务记录只保存文件标签和 SHA-256 指纹。可显式指定 `fable` 或 `claude-fable-5`；Skill 会把自然语言别名 `fable5` 规范化为后者。

## 设计参考

本项目参考了 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)
的产品思路。该项目让 Claude Code 用户调用 Codex 完成审查和委托任务；本项目
探索相反方向：由 Codex 继续负责编排，并把任务委托给用户本机的 Claude Code
CLI。

## 产品模型与 Balsamiq 风格原型

推荐的低保真产品模型是对话优先：先选择 Task 或专用 Review 意图，再跟踪对应 Job，最后按状态显式 Resume、Cancel、Apply 或 Discard。Jobs、Doctor 和 Transfer 是辅助入口，不是插件自有的独立后台。

![cc-plugin-codex 全仓 Balsamiq 风格线框原型](docs/prototypes/cc-plugin-codex-low-fidelity.svg)

故事板将九个 Skills 与 13 个 typed MCP tools 映射到 Intent → Job → Decision 主线，并标出 isolated-write 可信边界。详细说明见
[全仓原型说明](docs/prototypes/cc-plugin-codex-low-fidelity.md)。

## 安装

先把本仓库加入个人 Codex marketplace，再安装插件：

```text
/plugin marketplace add <owner-or-path>/cc-plugin-codex
/plugin install cc-plugin-codex@personal
```

本地 marketplace checkout 可使用等价的官方管理命令：

```sh
codex plugin add cc-plugin-codex@personal --json
```

重新安装会刷新版本化本机缓存；完成后仍需重启 Codex，使 Skills 和 hooks 重新加载。

安装后重启 Codex，使技能和 hooks 重新加载。运行 `/claude-setup` 可检查 Node.js、Claude Code、认证访问、插件存储和可选 review gate 配置。setup 只做诊断，不会替你安装软件或登录 Claude Code。

stdio server 使用官方 MCP SDK 2.0 协议内核。支持新版的 host 会通过 `server/discover` 协商 MCP `2026-07-28`；旧 host 继续使用 SDK 的 `2025-11-25`/`2025-06-18` 兼容路径。Codex 的实验性新版 client 路径还需要启用：

```toml
[features]
mcp_2026_07_28 = true
```

server 会为每条连接固定一个协议代际，运行时不需要执行 npm install。

实验开关是必要条件，但不能证明某个 Codex 构建已经实际启用 2026 client 路径。
截至 2026-07-29，Codex CLI `0.146.0-alpha.14` 和桌面内嵌的
`0.146.0-alpha.3.1` 在安装态测试中仍使用旧 `initialize` 握手。严格宿主门禁通过前，
应继续保留兼容路径：

```sh
npm run verify:mcp-hosts
```

该验收会检查当前用户的实验开关配置，并分别测试 `codex` CLI；在 macOS 上还会测试
`/Applications/ChatGPT.app` 内嵌的 Codex host。其他安装位置可通过
`CC_PLUGIN_DESKTOP_CODEX_EXECUTABLE` 显式指定。

更新用户缓存前，可运行 `npm run verify:mcp-hosts -- --candidate`。脚本通过临时
marketplace 安装 npm 包，逐文件核对后只在临时副本上接入测试探针。每个真实 Codex
宿主启动六次独立会话，对接模拟 Claude CLI，验证重启后取回结果、取消、隔离应用和
丢弃。它不验证用户缓存、真实模型推理或中断后的模型续跑。

从本地 marketplace 路径安装时，Codex 会快照该目录。如果开发 checkout 当时包含
`node_modules`，快照也可能携带一份未被使用的副本；这不改变运行时依赖模型。
Git/registry 发布物应排除开发依赖。

开发源码或 MCP 故障恢复时，只使用受限 admin 入口：

```sh
node scripts/claude-admin.mjs doctor
node scripts/claude-admin.mjs mcp probe
```

旧 normal `claude-companion` CLI 已在迁移门禁通过后删除。正常操作只能通过 Skills 与 typed MCP 执行；admin 入口不能启动 review/task，也不能 apply artifact。

## 更新

刷新 marketplace、重新安装插件，然后重启 Codex：

```text
/plugin marketplace update personal
/plugin install cc-plugin-codex@personal
```

`.codex-plugin/plugin.json` 中的构建元数据后缀用于刷新本地缓存；公开版本的基础版本仍与 `package.json` 保持一致。

技能文案使用 `<PLUGIN_ROOT>` 表示由 agent 解析的插件安装根目录。它不是 shell 环境变量，因此命令既不依赖目标仓库，也不依赖插件缓存的版本化目录层级。`/claude-setup` 会输出实际插件根目录、skills 目录和 manifest 路径，便于诊断。

## 配置

任务默认使用只读 `standard` profile：Sonnet、medium effort、最多 8 turns、第 6 turn 开始收口、$1.50 软预算和 300 秒超时。只有在确实需要 Claude 修改工作区时才请求写任务。写任务会在独立 clone 中运行并停在 `awaiting_apply`，需要另一次明确 apply 才会修改源工作区。typed request 字段包括 `task_profile`、`model`、`effort`、`max_turns`、`finalize_at_turn`、`max_budget_usd`、`context`、`resume_session_id`、`continue_session` 和 `background`。

Task profile 是显式资源 envelope：

| Profile | 模型 | Effort | Max turns | 收口 turn | 软预算 | 超时 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `quick` | Sonnet | low | 4 | 3 | $0.50 | 120s |
| `standard` | Sonnet | medium | 8 | 6 | $1.50 | 300s |
| `deep` | Opus | high | 16 | 12 | $5.00 | 900s |

插件不会根据 prompt 内容自动选择 deep 或 Opus。只有显式传入 `--task-profile deep` 或 `--model opus` 才会请求 Opus。`--model fable` 会原样透传，并可覆盖任一 task/review profile。插件不主动请求 Haiku，也不会传入 `--fallback-model`；Claude CLI 仍可能在内部选择辅助模型，插件会通过 `effective_models` 和 `model_usage` 如实展示。

环境变量：

| 变量 | 默认值 | 用途 |
| --- | ---: | --- |
| `CLAUDE_COMPANION_TASK_PROFILE` | `standard` | task 默认 profile：`quick`、`standard` 或 `deep` |
| `CLAUDE_COMPANION_TASK_EXECUTION_LEASE` | `off` | 启用持久 task 检查点与显式 typed resume |
| `CLAUDE_COMPANION_MODEL` | 未设置 | task 模型覆盖，包括 `sonnet`、`opus` 或 `fable` |
| `CLAUDE_COMPANION_EFFORT` | 未设置 | task effort 覆盖：`low`、`medium` 或 `high` |
| `CLAUDE_COMPANION_MAX_TURNS` | 未设置 | task 最大轮数覆盖 |
| `CLAUDE_COMPANION_FINALIZE_AT_TURN` | 未设置 | task 收口 turn 覆盖 |
| `CLAUDE_COMPANION_MAX_BUDGET_USD` | 未设置 | task 软预算覆盖 |
| `CLAUDE_COMPANION_TASK_TIMEOUT_MS` | 未设置 | task 墙钟超时覆盖 |
| `CLAUDE_COMPANION_REVIEW_BASE` | 未设置 | review 默认基准引用 |
| `CLAUDE_COMPANION_REVIEW_MODEL` | 未设置 | review 类命令的默认 Claude 模型 |
| `CLAUDE_COMPANION_REVIEW_PROFILE` | `standard` | 默认审查预算档位：`quick`、`standard` 或 `deep` |
| `CLAUDE_COMPANION_REVIEW_EVIDENCE_LEASE` | `off` | 启用实验性的单调用、MCP 有界 Review 取证路径 |
| `CLAUDE_COMPANION_BACKGROUND_TIMEOUT_MS` | `3600000` | 后台任务最长运行时间 |
| `CLAUDE_COMPANION_STARTING_TIMEOUT_MS` | `60000` | starting 状态失效时间 |
| `CLAUDE_COMPANION_RETENTION_DAYS` | `30` | 已完成任务保留天数 |
| `CLAUDE_COMPANION_MAX_COMPLETED_JOBS` | `100` | 每个工作区保留的已完成任务数量 |
| `CLAUDE_COMPANION_WRITE_ARTIFACT_TTL_MS` | `604800000` | 未 apply 的终态写 artifact 在 SessionStart 自动 discard 前的保留时间 |
| `CLAUDE_COMPANION_REVIEW_GATE` | 未设置 | 覆盖 review gate 状态：`1`/`true`/`yes`/`on` 或 `0`/`false`/`no`/`off` |

运行时配置优先级为：typed MCP 请求字段、项目配置、用户配置、环境变量、内置默认值。项目配置位于 `.codex/cc-plugin-codex.json`；用户配置位于 `~/.codex/claude-companion/config.json`，也可以通过 `CLAUDE_COMPANION_CONFIG_FILE` 指定。两者都使用以下结构：

```json
{
  "task": {
    "profile": "standard",
    "executionLeaseEnabled": false,
    "profiles": {
      "quick": { "model": "sonnet", "effort": "low", "maxTurns": 4, "finalizeAtTurn": 3, "maxBudgetUsd": 0.5, "timeoutMs": 120000 },
      "standard": { "model": "sonnet", "effort": "medium", "maxTurns": 8, "finalizeAtTurn": 6, "maxBudgetUsd": 1.5, "timeoutMs": 300000 },
      "deep": { "model": "opus", "effort": "high", "maxTurns": 16, "finalizeAtTurn": 12, "maxBudgetUsd": 5, "timeoutMs": 900000 }
    }
  },
  "review": {
    "base": "main",
    "model": "sonnet",
    "profile": "standard",
    "evidenceLeaseEnabled": false,
    "profiles": {
      "gate": { "model": "sonnet", "effort": "low", "maxTurns": 4, "finalizeAtTurn": 3, "evidenceUnits": 2, "evidenceMaxTurns": 6, "maxBudgetUsd": 0.2, "timeoutMs": 90000 },
      "quick": { "model": "sonnet", "effort": "low", "maxTurns": 6, "finalizeAtTurn": 4, "evidenceUnits": 3, "evidenceMaxTurns": 7, "maxBudgetUsd": 0.3, "timeoutMs": 120000 },
      "standard": { "model": "sonnet", "effort": "medium", "maxTurns": 12, "finalizeAtTurn": 9, "evidenceUnits": 5, "evidenceMaxTurns": 9, "maxBudgetUsd": 1, "timeoutMs": 240000 },
      "deep": { "model": "opus", "effort": "high", "maxTurns": 24, "finalizeAtTurn": 20, "evidenceUnits": 8, "evidenceMaxTurns": 12, "maxBudgetUsd": 3, "timeoutMs": 600000 }
    }
  },
  "jobs": { "backgroundTimeoutMs": 3600000 }
}
```

启用 Task Execution Lease 后，只读或隔离写 task 在触发 turn/cost 断路器时可返回
`checkpointed`，其中包含 session、已完成工作、剩余工作、验证信息、usage 与累计成本。
插件不会自动续跑；只有显式调用 `claude_task_resume` 并传入该 job ID 才会继续。
隔离写任务只能在原有且重新验证通过的 sandbox 中续跑，未完成时禁止 apply，只有收到
有效完成回执后才进入 `awaiting_apply`。模型、effort、profile、turn、预算、timeout 与
background 仍由调用方显式控制，不会自动 fallback 或扩大预算。

Claude 启动前会拒绝未知 section、未知字段、无效 JSON、非正数限制，以及超过内置安全上限的 review 配置。写权限不能写入配置文件；每个可写任务必须显式调用隔离写 tool，并在完成后显式 apply。

Codex 提供 `PLUGIN_DATA` 时，插件任务和配置存放在其中；直接运行脚本时，回退到用户的 Codex 数据目录。任务记录按工作区隔离，并采用原子写入。

只要 Claude CLI 提供相应字段，完成结果和结构化预算失败都会输出请求模型、实际模型、token 使用量、各模型使用量、总成本、turn 数、API 耗时和总耗时。结构化结果额外提供跨模型的 `total_tokens` 汇总字段；上游缺少的数据会返回 `null`。

task、result、review 和 adversarial-review 技能必须在面向用户的回复中回显这些指标。后台任务刚启动时还没有最终 usage；完成后通过 `claude-result` 获取。

## Prompt 契约

审查、任务和断点恢复支持可选的 `delegation` 对象。提供时必须包含四个非空字符串：
`objective`（目标）、`scope`（范围）、`constraints`（含用户最新限制）、`acceptance`（验收标准）。
服务端确定工具能力，主 Agent 负责最终核验、收尾、共享记忆和发布。
即使省略该对象，子任务也会通过标准输入收到这条边界。提示词不是访问控制；
如果运行时无法执行必要限制，就不要委派。不要复制密钥、全套全局规则或完整对话。

恢复带契约的断点时，向 `claude_task_resume` 重发原来的四个值。
插件先核对任务披露信息中的 SHA-256 摘要，再领取断点。缺失或变更时保留原断点。
旧式会话续接不能证明契约一致，不得用于恢复断点。
不使用 Task Execution Lease 的委派会关闭会话持久化。
不能把契约与旧式续接组合使用，也不能通过旧式 ID 续接已跟踪的委派会话。
插件跨工作区核对已跟踪的委派会话 ID。租约记录保留期间，在原执行目录（只读任务的工作区或写任务的隔离副本）
续接其他任务时，必须明确指定对应的会话 ID，不能隐式选择最近会话。
本地任务历史无法核实时，旧式续接返回 `delegation_unverified`。新任务和按任务 ID 恢复的入口仍可使用。
任务的提示模板哈希由边界模板和操作模板的哈希组合而成，不包含委派正文。

Prompt 是 `prompts/` 下带版本的文件，不是藏在命令处理器里的字符串。模板只允许白名单变量：缺少变量或传入意外变量都会在 Claude 启动前失败。每个被追踪的任务都会保存模板名称、版本和 SHA-256 hash，便于审计实际使用的 prompt 契约。

review 和 Stop gate prompt 使用 `schemas/` 下的 JSON Schema。插件仍保留可读文本，但机器决策使用 Claude 的结构化输出。用户任务文本会被包装成不可信任务内容，绝不会被当作插件控制指令。

审查 profile 会限制 turn、软预算和墙钟时间，但不会自动串行调用或 fallback 到其他模型。gate、quick、standard 请求 Sonnet；只有显式 deep review 请求 Opus。每次 review 必须报告已检查/跳过文件、不确定性、预算是否耗尽，以及需要时的定向 follow-up profile。小范围扫描使用 `quick`，日常审查使用 `standard`，安全、并发、迁移和核心状态机使用 `deep`。typed MCP 预算字段可以覆盖本次调用的 profile 默认值。

实验性的 Evidence Lease 路径默认关闭。启用后，每个 Review 只有一次 Claude 调用，且只暴露 `review_diff`、`review_file`、`review_context` 三个只读 MCP 工具；quick、standard、deep 分别获得 3、5、8 evidence units。额度归零时服务端实时把 phase 切为 `finalizing`，后续调用只返回不含新证据的结构化拒绝。`evidence_lease_exhausted` 表示正常停止调查，`cost_budget_exhausted` 与 `turn_limit_reached` 才是执行熔断。任何一种状态都不会自动 resume、retry、切换模型或追加预算。Review 的 `finalize_at_turn` 在 feature flag 关闭期间仅作为 deprecated 兼容提示保留。

Claude 的 `--max-turns` 限制 agentic turns，而上游返回的 `num_turns` 使用更宽的 usage 计数口径，因此数值可能更大。美元预算是 Claude CLI 可能略微超过的软目标；只有墙钟超时由插件强制作为硬执行上限。插件会保留两种 turn 数据和最终成本用于审计。

Evidence Lease 关闭时，大型 review 继续使用有界 manifest 与旧 diff adapter。启用后，diff 和补充上下文只能由 job-local evidence MCP 返回：每次响应最多 64 KiB，并通过 realpath 严格限制在工作区内。

`context=summary|diff|full` 声明发送的上下文粒度，不会暗中改写 prompt。旧兼容只读续接只允许二选一：`resume_session_id` 或 `continue_session`，默认仍是新任务。启用 Task Execution Lease 后，只读与隔离写 checkpoint 只能通过 `claude_task_resume(job_id)` 显式续跑；隔离写会复用并重新验证原 sandbox。结果和后台状态会返回简短披露摘要。`finalize_at_turn` 用于提示 Claude 在硬 turn 上限前开始停止扩展调查并收口。

## 安全模型

- 启用 Evidence Lease 的 review/adversarial review 会关闭全部 Claude 内置工具，使用精确 MCP allowlist，并从唯一空 control cwd 启动。feature-off 兼容路径和默认只读 task 保持原有 plan-mode 行为。
- 写权限必须通过 task 的 `--write` 显式开启，并先通过精确 Claude 版本、平台、策略 hash 和 canonical executable hash 的 sandbox preflight；Claude `acceptEdits` 只在独立 standalone clone 中运行。
- 成功写任务只生成 owner-only patch artifact 并停在 `awaiting_apply`。Apply 不会 stage、commit、merge 或 push；重叠路径漂移会硬阻断，非重叠漂移需要携带相同 patch hash 再次确认；discard 会删除 artifact 和隔离工作区。如果 apply 已开始但无法验证结果，任务进入 `recovery_required`：插件不自动回滚或清理，必须人工检查保留的 artifact。
- 可选 Stop review gate 默认关闭。只有用户明确要求时才通过 `claude-companion-admin review-gate enable|disable` 修改；该 break-glass 入口在 MCP 不可用时仍可工作。gate 使用独立预算（默认 4 turns、$0.20、90 秒），并缓存 30 分钟内未变化的 verdict，避免重复 Stop 反复调用模型。
- Claude 认证信息始终保留在 Claude Code 的凭据存储中；插件不会读取或保存凭据。
- 后台 prompt 请求文件仅文件所有者可读，由 worker 消费后立即删除。任务状态只保存元数据和最终结果。
- 取消操作会终止本插件创建的进程树。在进程树信号机制不同的平台上，这是 best-effort 行为。

## 后台任务

后台任务要求宿主通过 `ps` 提供 POSIX 进程组和启动时间。缺少这项能力的环境（包括当前 Windows 实现）会在发送提示词前拒绝后台任务。若无法确认旧任务的进程身份，插件会提示人工恢复，不会只凭 PID 终止进程。

应用补丁中断后，会话启动时只核对结果，不自动重放。确认尚未发给 Git 且原文件未变时恢复为待确认；确认已发给 Git 且全部目标文件符合预期时标为已应用。其他情况保留现场，见[恢复规则](docs/invariants.md#phase-4-recovery)。

通过相应 Skill/MCP tool 请求后台执行。后台 worker 消费 Claude 的 `stream-json` 事件，并报告 investigating、editing、verifying、retrying 和 finalizing 等阶段。`claude_jobs_list` 默认只返回有界的工作区历史；global 和 filters 必须显式请求。status、result、cancel、apply、discard 都必须提供 job ID，不再存在隐式 latest。等待由客户端有界轮询 `claude_job_status`，server 不持有长轮询。会话开始时会校正失效记录；会话结束时会清理过期的已完成记录，但绝不会终止仍在运行的任务。

MCP 无法启动时，`claude-companion-admin` 只允许 doctor/probe、review-gate 控制、job list/reconcile/cancel、artifact inspect/安全 discard；不能启动 review/task，也不能 apply artifact。`partial_apply` 永远需要人工恢复，不能自动 discard。

待应用补丁和可续跑检查点不占普通历史记录配额。写入成果由 SessionStart 按独立 TTL 清理。子任务结束或生成检查点后，状态校正会把父任务标为 `resumed`，请通过 `resumed_by_job_id` 查看子任务结果。取消请求中断 10 秒后，如果仍无法确认进程退出，插件将保留记录并提示人工恢复，不会对旧 PID 再次发送终止信号。

Claude 的 `error_max_turns` 等原始错误 subtype 会被保留并映射为稳定错误类型、恢复建议和可用的 resume session。Resume 始终需要显式触发；当后台 resume 能关联到历史任务时，status/result JSON 会显示 `parent_job_id` 和 `cumulative_chain_cost_usd`，插件不会自动 resume 或重试。旧版任务只在读取时归一，并标记为 `legacy-partial`，不会回写历史文件。

## 平台支持

源码面向 macOS、Linux 和 Windows，并在 GitHub Actions 中使用 Node.js 22。macOS 和 Linux 运行完整行为测试；在 fake CLI fixture 替换为 Windows 原生可执行文件之前，Windows 只验证元数据和 JavaScript 语法。

| 平台 | 状态 | 说明 |
| --- | --- | --- |
| macOS | [已验收构建清单](config/sandbox-compatibility.json) | 精确匹配二进制、版本、策略和写入模式 |
| Linux | read/review 为 CI 目标；write 默认不可用 | write 需要 bwrap+socat 及验证后的 manifest 条目 |
| Windows | read/review 语法 CI；write 不支持 | 初版不承诺 native write sandbox |

CI 的行为覆盖当前验证 macOS 和 Linux。真实 Claude 调用仍依赖凭据和本机 Claude Code 行为，因此属于单独的认证 E2E 检查。

## 验证

先安装锁定的开发依赖，再运行发布检查：

```sh
npm ci
npm run check
```

它会检查 JavaScript 语法、元数据一致性、九个技能入口、已提交 MCP bundle 的可复现性、每个被打包 npm 依赖的完整许可证文本和完整 Node 测试套件。生成的运行时许可清单位于 `mcp/dist/THIRD_PARTY_LICENSES.txt`。修改 `mcp/source/server.mjs` 后运行 `npm run build:mcp`。`node scripts/check.mjs --syntax-only` 会检查元数据、bundle 和语法，但不运行行为测试。

可单独运行 `npm run check:reliability` 检查[可靠性回归](docs/invariants.md)。常规测试还会解包 npm 产物，用模拟 CLI 验证后台任务。[目标架构](docs/architecture.md)不代表当前版本已提供这些保证。

在 macOS 上，可用 `node test/verify-sandbox-qualification.mjs --startup-check`
检查已登记的 Claude Code 构建。首次启动只允许预期的空目录变化，二次初始化
必须稳定。这个模式不发送用户任务，使用模拟结果验证补丁和丢弃流程，
因此 `accepted: false` 符合预期。真实认证使用同一基线，之后受保护区域的任何
变化都会导致失败。两种模式都不会更新兼容清单。

`node test/verify-sandbox-qualification.mjs --permission-check` 用本机回环服务模拟模型响应，
由实际签名的 Claude CLI 判定权限。预期原生 Read 和 Write 能操作隔离副本，
不能读写临时源目录、产物目录和状态目录里的测试文件，Write 也不能写入副本的
`.git`。预期 Bash 在执行 `node probe.mjs` 前拒绝请求。这只能验证工具权限，
不能证明运行中的命令受系统沙箱约束。即使对照测试通过，也会报告
`accepted: false`，不会放行正式写入。

`files-v1` 仅开放 Read、Write，不开放命令执行、MCP 工具或会话续跑。
它要求单独验证可执行文件和工具契约。运行
`node test/verify-sandbox-qualification.mjs --files-check` 可进行本地回放。
见[文件模式验收记录与限制](docs/file-write-qualification.md)。每个构建都需单独验收，
同版本的不同二进制可分别登记。记录缺失或冲突时拒绝写入，不回退到命令模式。
该模式不支持 Task Execution Lease。新 macOS 构建登记前，可用独立核实的版本号和哈希运行
`node test/verify-sandbox-qualification.mjs --files-check --candidate <版本号> <SHA-256>`。
此本地探测不会修改运行时权限。

## 故障排查

- **找不到 `claude`：** 安装 `@anthropic-ai/claude-code`，确认它位于 `PATH` 中，然后重新运行 `/claude-setup`。
- **Claude 报告认证失败：** 交互式运行 `claude` 并完成登录。插件不能代替你登录。
- **Codex 无法访问 Claude 凭据：** 自动审批模式下，如果已知 workspace 边界会阻止 Claude，skill 会直接发起可升级权限的工具调用，不会先要求你确认；完全访问模式下则直接执行，不申请 escalation。workspace sandbox 且禁止审批时无法读取外部凭据存储，应切换权限配置而不是重复尝试。手动审批模式只有在确实需要 escalation 时才会弹出确认。如果 host policy 拒绝仓库内容外发，只有权限配置或 host authorization 实际变化后才应重试；仅在对话中表示同意并不会改变该边界。
- **任务似乎卡住：** 运行 `/claude-status <id> --wait --timeout-ms ...`。SessionStart 校正也会标记死亡、失效或超时任务。
- **review 没有包含 diff：** 大型变更会提供改动文件清单，而不是直接注入过大 diff；Claude 可以使用只读工具检查文件。
- **更新后 skill 没有变化：** 重新安装插件并重启 Codex；marketplace cache 使用 manifest 版本作为 key。
- **2026 host 门禁失败：** server 已支持 2026，但已安装的 Codex host 仍选择旧 MCP
  client。保留 `mcp_2026_07_28 = true`，在新 Codex 构建可用后升级并重跑
  `npm run verify:mcp-hosts`；门禁通过前不要移除 server 的旧协议兼容。

## 卸载

先关闭可选 gate，再卸载插件并重启 Codex：

```text
/claude-setup --disable-review-gate
/plugin uninstall cc-plugin-codex@personal
```

卸载插件不会删除 Claude Code 或其认证信息。如果不再需要，可以单独删除插件数据目录中持久化的任务历史。

## 许可证

Apache-2.0。参见 `LICENSE` 和 `NOTICE`。
