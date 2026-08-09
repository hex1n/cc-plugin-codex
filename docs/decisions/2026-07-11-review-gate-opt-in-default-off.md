# Review-gate opt-in、默认关

**模式**: Decision
**深度**: Light
**状态**: implemented-active
**日期**: 2026-07-11(2026-08-09 补录为决策文档,含演进注记)

## 决策

镜像参考实现的 Stop 钩子方向反转:Codex 收尾时经 Stop hook 触发 Claude 复审 Codex 本回合产出,发现问题则返回 `{"decision":"block", ...}` 阻止收尾。该门控**默认关闭**,仅可显式启用(setup 的 review-gate enable)。

## 理由

方向反转后是 Claude 复审 Codex,门控循环会**双向消耗**两边的模型额度,风险高于参考实现的单边场景。因此必须 opt-in、默认关、带显式警告,只在用户主动监控时开启。

## 演进注记(截至 2026-08-09)

- 默认关有代码保证:review-gate 配置缺失时回落 `enabled: false`(`scripts/lib/config.mjs`,`source: "default"`);启停经管理接口显式操作(`scripts/lib/admin-service.mjs`)。
- 原始决策记录过一条局限:"机制上无回合数/额度上限保护,靠文档警告兜底"。该局限已被解除——现有 review evidence lease 与 task execution lease(`scripts/lib/review-evidence-lease.mjs`、`scripts/lib/task-execution-lease.mjs`)提供 turn/cost 熔断,review 亦有预算化 profile 约束 token 用量。
