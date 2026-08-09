# 用 Claude Code headless CLI 驱动,而非 Agent SDK

**模式**: Decision
**深度**: Light
**状态**: implemented-active
**日期**: 2026-07-11(2026-08-09 补录为决策文档,含演进注记)

## 决策

helper 通过 spawn `claude --print --output-format json` 驱动 Claude Code,不使用 Claude Agent SDK。

## 理由

- `claude -p` 复用用户本地 Claude Code 的安装与订阅登录态,与本项目"复用本地已有运行时、不引入独立运行时"的哲学一致(参考实现 codex-plugin-cc 对 Codex 侧采用同样策略)。
- CLI 语言无关,helper 可以用 Node `spawn` 直接驱动,不把实现绑死在特定 SDK 语言栈上。
- Agent SDK 可能走独立的 credits 计费,与交互式订阅不同账,引入用户不可预期的成本面。

## 后果

- 放弃 SDK 的进程内流式与 AbortController 优雅中断;后台取消依赖进程树终止(见 [2026-07-11-detached-jobs-no-broker.md](./2026-07-11-detached-jobs-no-broker.md))。
- 若日后确需进程内流式或更细粒度中断,应先把"驱动 Claude"抽象为可替换接口,再评估接入 SDK。

## 演进注记(截至 2026-08-09)

- 决策核心不变:`scripts/lib/claude.mjs` 仍以 `claude --print --output-format json` 为基础调用,依赖清单中无 Agent SDK。
- 一处安全加固:prompt 不再作为 argv 参数传递,改经 stdin 送入子进程(`scripts/lib/process.mjs`),避免 prompt 进入进程参数可见面。该演进由 [2026-07-14-typed-mcp-stdin-sandbox-design.md](./2026-07-14-typed-mcp-stdin-sandbox-design.md) 决策。
- 流式场景使用 `--output-format stream-json --verbose`,仍在 CLI 契约内。
