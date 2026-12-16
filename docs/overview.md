# 流程总览

这是一套为「**一位 owner + 一个 Lead Agent + 多个 Worker Agent + 一个独立 Reviewer**」设计的 Git 原生协作流程。

## 1. 五个角色

| 角色 | 谁 | 主要职责 | 不做什么 |
|---|---|---|---|
| **Owner** | 人类负责人 | 定目标、批准黄/红级事项、最终验收 | 不直接改并行中的 worktree |
| **Lead** | 主控 agent（PM / 管家） | 写 issue、拆车道、派工、合流、开 PR、维护看板 | 不自己审自己的产出 |
| **Lane Worker** | 子 agent / 并行会话 | 只在声明的 glob 与 worktree 内实现并跑验收 | 不越界、不合并、不改共享控制面 |
| **Independent Reviewer** | 全新上下文的 agent | 只读评审包、复跑命令、逐项三态判定 | 不在评审期间改任何文件 |
| **Scribe** | Lead 或独立角色 | 写 journey、决策记录、交接摘要、沉淀 skill | 不把流水账当方法 |

小任务可以由 Lead 兼任 Worker 与 Scribe，但**独立评审不能由作者本人承担**。

## 2. 一张图

```mermaid
flowchart TD
  A["Owner：目标 + 边界"] --> B["Lead：Issue + 验收标准"]
  B --> C["Lead：flow.json 拆车道"]
  C --> D["harness dispatch：每条车道独立 worktree"]
  D --> E1["Lane A Worker"]
  D --> E2["Lane B Worker"]
  E1 --> F["Lead：fan-in 收证据"]
  E2 --> F
  F --> G["评审包 packet_check"]
  G --> H["Independent Reviewer：只读三态判定"]
  H --> I["PR + CI 三判据"]
  I --> J["Merge + journey 当天节"]
  J --> K["可选：skill 沉淀 / 复盘"]
```

## 3. 为什么用「车道」而不是「按人分工」

并行失败的头号原因是**文件争用**，不是角色不够多。

- 车道 = 一组**互不相交的文件 glob** + 一条可独立验证的任务 + 一条可执行验收。
- 默认 0–2 条车道：绝大多数任务不该拆；拆得越多，合流与 token 成本越高。
- 硬上限 5 条；车道的文件集合由 `scripts/harness/flow_check.cjs` 机器校验。
- 每个车道有自己的分支和 worktree：`<type>/<issue>-<slug>-<laneId>`。
- 共享控制面（`AGENTS.md`、`journey.md`、`package.json`、`.workflow.json`、`.github/**`）永远不归车道改，只由 Lead 在合流时处理。

## 4. 产物清单

| 阶段 | 产物 | 位置 | 闸门 |
|---|---|---|---|
| Issue | 一句话目标 + 验收 | GitHub Issue 模板 | 人工 / Lead |
| 计划 | `flow.json` | 任意路径，例如 `.harness/flows/<issue>.json` | `flow_check.cjs` |
| 状态 | `run.json` | 默认 `.harness/runs/<date>-<slug>.json` | `state.cjs` |
| 车道结果 | `lane-result.json` | 由 `state.cjs lane` 落盘 | git 实测文件集合 + 测试退出码 |
| 评审包 | `packet.md` | 任意路径 | `packet_check.cjs` |
| 评审结论 | `review.json` | 由 `state.cjs review` 落盘 | 三项约束 + 指纹 |
| PR | 标题 + 正文 + 证据 | GitHub | `git-gate` + 项目 CI |
| 记忆 | `journey.md` 当天节 | 仓库根 | `add_entry.py` + git gate |
| 方法 | `.claude/skills/<name>/SKILL.md` | 同步至 `.agents/skills/` | 四道闸 + 人工评审 |

## 5. 最小走法（单车道）

```bash
# 1) 写一个 flow.json（见示例）
node scripts/harness/flow_check.cjs .harness/examples/flow.example.json

# 2) 建 run + 派发 worktree
node scripts/harness/state.cjs init .harness/examples/flow.example.json .harness/runs/demo.json
node scripts/harness/state.cjs advance .harness/runs/demo.json dispatch
# 然后在 .worktrees/<...>/lanes/<lane> 里实现并跑验收

# 3) 记录车道结果 → 准备评审包/评审 → 开 PR → 合入 → 写 journey
```

> 详细字段、命令与状态机见 [多 Agent 编排](multi-agent-orchestration.md)。  
> 完整交付门禁见 [交付流程](delivery-flow.md)。  
> 角色 prompt 见 [prompts](prompts/README.md)。

## 6. 适用与不适用

**适合**：多会话并行、需要 owner 审批的仓库、希望流程可审计的小团队、开源项目维护。

**不适合**：一次性只读问答；没有测试或验收命令的探索性项目（先把验收写出来）；期望用更多 agent 替代清晰需求。

## 7. 从哪里继续读

1. [协作手册](collaboration-playbook.md)：并行时的判断与纪律
2. [交付流程](delivery-flow.md)：七步、CI 三判据、PR 分级
3. [多 Agent 编排](multi-agent-orchestration.md)：harness 命令与数据结构
4. [评审协议](review-protocol.md)：评审包与三态输出
5. [证据与汇报](evidence-and-reporting.md)：怎么报结果、怎么验
6. [记忆与日志](memory-and-journal.md)：journey 与上下文交接
7. [上下文预算](context-budget.md)：长会话防溢出
8. [知识沉淀](knowledge-capture.md)：什么时候写 skill
9. [安全与隐私](security-and-privacy.md)：公开仓库边界
