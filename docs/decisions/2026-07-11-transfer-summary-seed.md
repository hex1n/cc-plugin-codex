# 反向 transfer 降级为摘要播种

**模式**: Decision
**深度**: Light
**状态**: implemented-active
**日期**: 2026-07-11(2026-08-09 补录为决策文档)

## 决策

`claude-transfer` 不做 faithful 会话导入,而是把当前 Codex 对话压成 digest(目标、决策、改动文件、验证、阻塞、下一步),作为开场 prompt 交给一个**新的** Claude Code 会话,或输出可直接执行的 `claude "<digest>"` 命令。

## 理由

参考实现 codex-plugin-cc 的 transfer 依赖 Codex 原生的外部会话导入能力(Claude→Codex 方向)。反向(Codex→Claude)没有对应的一等能力:Claude Code 无外部会话导入,`--resume` 只认自己创建的会话。

## 否决的替代方案

- **自研 rollout→claude-jsonl 转换器**:能 faithful 续接,但紧耦合 Claude Code 未公开、不稳定的内部 transcript 格式,一次上游更新即碎——否决。
- **v1 不提供 transfer**:可行,但保留一个有损而稳健的 transfer 更贴近 full-mirror 目标。

## 后果

transfer 语义变弱:有损、无逐轮历史。换来零格式耦合、跨 Claude Code 版本稳健。

## 演进注记(截至 2026-08-09)

决策原样生效:`skills/claude-transfer/SKILL.md` 明确声明 "summary seed rather than a faithful session import",且不自动启动 Claude、不经 MCP 工具执行。
