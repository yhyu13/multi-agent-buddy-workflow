# AGENTS.md — [PROJECT_NAME] 多 Agent 协作总纲

> 任何 agent（Claude Code / Codex / Cindy / 其他）在本仓库动手前必读本文件。
> 本文件只放两类东西：**门禁**（违反即回退）与**指针**（细节在链接文档）。
> 判据：违反了要回退的写在这里；只是怎么做得更好的，写进 `docs/` 并在此留一行指针。

## 一、开工前：三问

1. **这次是什么级别的工作？** 小改动直接走交付七步；非平凡改动先在 issue 里写一句话目标与可判定验收，再动手。
2. **「完成」的证据是什么？** 写出一条能跑的命令或能打开的产物；退出码、通过/失败数、文件位置缺一不可。没有验收命令不开工。
3. **会碰谁的文件？** 先看 open issues / PRs、`git worktree list` 与 `.worktrees/`；同一文件同一时刻只允许一个写者。

开工前读：[流程总览](docs/overview.md) → [协作手册](docs/collaboration-playbook.md)。  
涉及分支、交付、评审、上下文或沉淀时，按下方指针进入对应文档。

## 二、门禁 1 · 交付七步（不可跳步）

| # | 步骤 | 硬要求 |
|---|---|---|
| 1 | 开 issue | 一句话目标 + 可判定验收标准 |
| 2 | worktree 隔离 | `git worktree add ".worktrees/<任务名>" -b "<type>/<slug>" origin/main`；不在主工作区直接改 |
| 3 | 开 PR | 标题符合 conventional commit，带分级标记；正文含 `Closes #N` / `Refs #N` 与验证证据 |
| 4 | 独立评审 | 全新上下文的 reviewer 审 diff；不允许自审；Critical / Important 未处理不许 merge；结论留在 PR |
| 5 | GitHub merge | 禁止本地 merge、禁止直推 main；按 [CI 三条判据](docs/delivery-flow.md#3-ci-绿的判据) 确认 |
| 6 | 测试绿才关 issue | CI 绿 + merge 后本地复跑相关验证；关 issue 时附实际输出 |
| 7 | 写 journey | 用 `journey-keeper` 追加当天节：做了什么 + 产出（PR / 文件） |

**CI 三条判据（同时成立）**：① 没有一条还在跑；② 没有一条不是 SUCCESS（SKIPPED / NEUTRAL 不算绿）；
③ 预期检查全部出现过，名单来自 `.workflow.json` 的 `expectedChecks`。看不到某条 ≠ 它通过了。

**红线回退**：代码改动无 issue/PR · 主工作区直接改代码 · 无独立评审就 merge · 本地 merge / 直推 main ·
CI 红还关 issue · 绕过闸门不写原因。细则见 [交付流程](docs/delivery-flow.md)。

## 三、门禁 2 · 四条硬红线

| # | 红线 | 判据 |
|---|---|---|
| 1 | **安全与隐私** | 密钥、凭证、用户数据、私有素材永不入库；敏感路径在 `.workflow.json` 与 `.gitignore` 双写；缺失时必须优雅降级 |
| 2 | **事实与证据** | 结论必须带出处（文件:行、命令、退出码、截图）；未运行写「未验证」；不编数字，不夸大因果 |
| 3 | **单一实现** | 同一需求只保留一份实现与一份判据；阈值、正则、枚举、事件名从真源导入或加断言锁住 |
| 4 | **范围** | 只改本 issue 声明的文件；顺手发现的问题另开 issue，不夹带 |

**冲突裁决序**：安全与隐私 > 事实与证据 > 可判定验收（闸门 / CI）> 实现成本 > 体验。

## 四、门禁 3 · journey 与决策记录

- `journey.md` 是本仓库唯一的跨会话进度日志。**不写 = 下一个会话不知道做过什么。**
- 主键是日期：`### YYYY-MM-DD · 当日主线一句话`。禁止新增全局 `Entry N` 编号。
- 用脚本写入，不手工粘贴：
  `python .claude/skills/journey-keeper/scripts/add_entry.py journey.md --title "..." --done "..." --output "#123"`
- 不可回退的选型、砍范围、改纪律，同时写进 journey 的「决策记录」，写清初版方案为何被推翻。
- 发现之前写错了：追加新节更正，不改历史节。收工前检查当天节是否存在。

细则：[记忆与日志](docs/memory-and-journal.md)。

## 五、并行车道（≥2 个 worker 或 agent 时）

1. 每把「刀」先写 `flow.json`：`issue`、`slug`、`maxLanes`（硬上限 5）、每条车道的 `globs`、`task`、`accept`。
2. 车道文件集合必须两两不相交，且不碰共享控制面（`AGENTS.md`、`journey.md`、`package.json`、`.github/**`、`.workflow.json`）。
3. 用 harness 落盘状态、派发 worktree、收集结果、校验评审包、核对 CI：
   `node scripts/harness/flow_check.cjs <flow.json>` → `state.cjs init/advance`。
4. 评审包只允许事实（产物 / 范围 / 验收 / 坐标 / 命令 / 原文引用），不许夹带作者结论。
5. 独立评审必须零上下文、只读；评审前后工作区指纹必须一致。三态输出：通过 / 存疑 / 证据不足。

细则：[多 Agent 编排](docs/multi-agent-orchestration.md) · [评审协议](docs/review-protocol.md)。

## 六、机器闸门与命令

```bash
node scripts/install_git_hooks.cjs    # 新克隆先装 pre-commit / pre-push
npm test                              # 模板自检 + harness 正反例测试
npm run git:gate                      # 分支名 / journey / 敏感文件 / CRLF
npm run git:health                    # 工作区 / remote / 主干同步体检
node scripts/harness/flow_check.cjs <flow.json>
```

- 预期检查名单在 `.workflow.json` 的 `expectedChecks`；改它必须同步 [交付流程](docs/delivery-flow.md)。
- 敏感路径在 `.workflow.json` 的 `sensitivePaths`；新增敏感目录同时改 `.gitignore`。
- 绕过本地 hook 只有一种情况：清楚后果并在 PR 正文写明原因。

## 七、汇报格式

- **结论先行**：先说结果，再说证据；没验证写「未验证」。
- **证据可复算**：命令、退出码、通过/失败数、文件路径或 PR 号；推断标注「推断」。
- **不掩盖没做的事**：写清未覆盖的视口 / 平台 / 场景。
- **收尾给一个总结与下一步**：不堆过程流水账。

细则：[证据与汇报](docs/evidence-and-reporting.md) · [上下文预算](docs/context-budget.md)。

## 八、使用本模板后先做

1. 全局替换 `[PROJECT_NAME]` 与 `.workflow.json` 的 `project`；填写本项目真源文档入口。
2. 按项目实际改 `.workflow.json` 的 `expectedChecks`、`sensitivePaths`。
3. 在 GitHub 设置 `main` 分支保护：要求 PR、要求 `expectedChecks` 通过、禁止强推与删除。
4. 删除或改写本文中不符合本项目实际的段落；**不要让规则比实际闸门更严或更松。**
