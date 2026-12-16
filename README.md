# Multi-Agent Buddy Workflow

一个 **Git 原生、宿主无关、可直接 Fork 使用** 的多 Agent 协作模板：一位 owner 带着一个 lead agent 和多个并行 worker，把「想清楚 → 分车道 → 隔离开发 → 独立评审 → 机器闸门合入 → 写入记忆」做成可执行的闭环。

> 从一套真实运行过的多 Agent 协作实践中脱敏抽取；不包含任何业务代码、商业资料、私有数据或第三方受版权保护的模板。  
> 适用于 Claude Code、Codex、Cindy 或任何能读写文件、执行命令的 agent。

## 为什么需要它

多 Agent 并行最常见的失败不是「模型不够聪明」，而是四件事没有落成机制：

- **并行互相踩文件**：两个 agent 改同一文件，合并时才发现语义冲突。
- **写完就算完成**：没有可复跑的验收命令，没有负向测试，假绿一路放行。
- **评审走过场**：让做过的人自己审，或者评审时顺手改代码。
- **记忆断代**：上一个会话的决策与坑没有落到文件，下一个会话重新踩一遍。

本模板把对应的解法做成机器可判定的闸门：**不相交车道 + 独立评审包 + 前后指纹 + CI 三判据 + day-by-day journey + 可复用 skill**。

## 包含什么

| 模块 | 作用 |
|---|---|
| `AGENTS.md` / `CLAUDE.md` | 所有 agent 的统一契约：门禁、红线、指针 |
| `docs/` | 协作手册、交付流程、评审协议、证据与汇报、上下文预算、安全边界 |
| `docs/prompts/` | 可直接粘贴的 lead / lane worker / reviewer / handoff prompt |
| `.claude/skills/` 与 `.agents/skills/` | git-collaboration、journey-keeper、skill-distill、prompt-pro、multi-agent-orchestrator |
| `scripts/harness/` | 车道校验、状态机、worktree 派发、评审包校验、指纹、CI 三判据、journal |
| `scripts/git_gate_check.cjs` / `git_health_check.cjs` | 本地与 CI 共用的流程闸门与仓库体检 |
| `scripts/git-hooks/` | pre-commit / pre-push 本地第一道闸门 |
| `.github/` | Issue 模板、PR 模板、含 `gate` 与 `test` 两个检查的 GitHub Actions |
| `journey.md` | 跨会话时间线（日期主键，不抢号） |

## 快速开始

要求：**Node.js ≥ 22.16**（零运行时依赖）；写入 journey 另需 Python 3（仅标准库）。工作流脚本不要求你的业务项目使用 Node。

```bash
# 1. 使用 GitHub 的 "Use this template" 创建自己的仓库，然后：
git clone <your-repo> && cd <your-repo>
node scripts/install_git_hooks.cjs
npm test

# 2. 跑一遍闸门与体检
npm run git:gate
npm run git:health

# 3. 改配置：项目名、CI 检查名单、敏感路径
#    -> .workflow.json
#    -> AGENTS.md 中的 [PROJECT_NAME]
```

## 一次完整的多 Agent 闭环

```mermaid
flowchart LR
  A[Owner Brief] --> B[Issue + 验收]
  B --> C[Lead 拆车道 flow.json]
  C --> D[dispatch worktrees]
  D --> E1[Lane A]
  D --> E2[Lane B]
  E1 --> F[fan-in 收集证据]
  E2 --> F
  F --> G[评审包 packet_check]
  G --> H[独立 Reviewer]
  H --> I[PR + CI 三判据]
  I --> J[Merge + journey]
```

1. **Owner** 给出目标与边界；**Lead** 把它写成一句话 issue 与可判定验收。
2. Lead 把可并行部分拆成互不相交的车道（默认 0–2 条，硬上限 5），写进 `flow.json`。
3. `state.cjs` 为每条车道创建独立 worktree 与分支，worker 只在自己的 glob 内工作。
4. 车道结束后由 Lead 合流；评审包只含事实，交给**全新上下文的 Reviewer**。
5. Reviewer 只读、逐项给三态判定（通过 / 存疑 / 证据不足）；评审前后工作区指纹必须一致。
6. PR 通过 `.workflow.json` 的预期检查后合入；最后用 `journey-keeper` 追加当天节。

## 最小命令表

```bash
node scripts/harness/flow_check.cjs .harness/examples/flow.example.json
node scripts/harness/state.cjs init .harness/examples/flow.example.json
node scripts/harness/state.cjs show .harness/runs/<run>.json
node scripts/harness/packet_check.cjs <packet.md> --template=code
node scripts/harness/fingerprint.cjs > tmp/fp.json
node scripts/harness/review_guard.cjs tmp/fp.json
node scripts/harness/ci_check.cjs --json <checks.json>
node scripts/harness/journal.cjs --title "..." --done "..."
```

> 完整流程见 [`docs/overview.md`](docs/overview.md) 与 [`docs/delivery-flow.md`](docs/delivery-flow.md)。

## 使用后必须改的 5 件事

1. `.workflow.json`：`project`、`expectedChecks`、`sensitivePaths`、`journeyFile`。
2. `AGENTS.md`：替换 `[PROJECT_NAME]`，把真源文档入口换成你的项目文档。
3. GitHub 分支保护：`main` 要求 PR、要求 `expectedChecks` 对应的检查、禁止强推。
4. 按项目实际追加测试命令到 `package.json` 的 `test` 脚本（不要删 harness 测试）。
5. 选择你自己的许可证；本模板不预设许可证。

## 目录结构

```text
AGENTS.md                     统一代理总纲（门禁 + 指针）
CLAUDE.md                     Claude 壳（@AGENTS.md）
.workflow.json                项目级配置（检查名单 / 敏感路径 / 主分支）
journey.md                    跨会话时间线
docs/
  overview.md                 流程总览与角色
  collaboration-playbook.md   协作判断与并行纪律
  delivery-flow.md            交付七步 / CI 三判据 / PR 分级
  multi-agent-orchestration.md  车道与 harness 使用
  review-protocol.md          评审包与三态评审
  evidence-and-reporting.md   证据标准与汇报格式
  memory-and-journal.md       journey / 决策记录 / 交接
  context-budget.md           上下文预算与溢出防御
  knowledge-capture.md        skill 沉淀四道闸
  security-and-privacy.md     公开仓库与私有内容边界
  prompts/                    可直接使用的角色 prompt
scripts/
  harness/                    状态机与 7 个闸门（含正反例测试）
  git_gate_check.cjs          流程闸门（本地 / PR）
  git_health_check.cjs        仓库体检
  install_git_hooks.cjs       hook 安装器
  check-template.cjs          模板自检（占位符 / 密钥 / 镜像一致性）
  git-hooks/                  pre-commit / pre-push
.claude/skills/               与 .agents/skills/ 同步的常驻技能
.github/                      issue / PR 模板与 GitHub Actions
```

## 边界

- 本模板不包含任何真实业务代码、客户数据、内部文档、密钥或部署地址。
- 工作流脚本是协作基础设施，不替代你项目的测试与分支保护。
- 许可证由使用者在派生仓库中自行选择。
