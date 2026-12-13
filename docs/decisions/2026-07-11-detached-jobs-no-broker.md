# 后台任务用 detached 进程 + job 记录,不做 broker

**模式**: Decision
**深度**: Standard
**状态**: implemented-active
**日期**: 2026-07-11(2026-08-09 补录为决策文档,含演进注记)

## 决策

后台执行模型为:spawn detached 子进程 → 持久化 job 记录(PID、session id、log、status)→ status 轮询 / result 读取最终 JSON / cancel 终止进程树。**不引入** broker 一类的共享常驻多路复用层。

## 理由

参考实现 codex-plugin-cc 需要一整套 broker(单飞多路复用 + 中断穿透)来共享唯一的 Codex app-server,因为那是一个有状态、不支持并发客户端的常驻后端。本项目的被驱动方是 `claude -p`:每次调用都是独立 OS 进程,没有需要多路复用的共享常驻服务,broker 在这里既无对应物也无必要。

刻意记录一个"反直觉"点:读过参考实现的人会来找 broker——这里没有是**故意的设计选择**,不是遗漏。

## 后果

- 简单性与并发度都优于参考实现:多任务真并行,无 broker 生命周期、无 busy 错误、无中断状态机。
- 代价:失去协作式优雅中断,cancel 是进程树硬终止,无 aborted 部分结果。

## 演进注记(截至 2026-08-09)

- 决策核心不变:仓库中无 broker 层;detached spawn 与 job 记录体系仍是后台执行的骨架(`scripts/claude-job-worker.mjs`、`scripts/lib/process.mjs`、`scripts/lib/state.mjs`)。
- 架构上新增了常驻的 typed MCP server 与共享 application service([2026-07-14-typed-mcp-stdin-sandbox-design.md](./2026-07-14-typed-mcp-stdin-sandbox-design.md))。这不是 broker 的回归:它是调用协议层,Claude 子进程仍逐次独立 spawn,不存在对共享有状态后端的多路复用。
- "cancel 只有硬杀、无部分结果"的后果已被部分缓解:`scripts/lib/task-execution-lease.mjs` 引入 working/finalize 两阶段与 turn/cost 熔断,为任务保留受控收尾窗口,而非只有硬终止一条路。
