# 交付流程

## 1. 交付七步（不可跳步）

| # | 步骤 | 做什么 | 完成判据 |
|---|---|---|---|
| 1 | **开 Issue** | 一句话目标 + 可判定验收标准 + 边界 | issue 里能读出「改什么、怎么算完成、什么不碰」 |
| 2 | **Worktree 隔离** | 从最新 `origin/main` 切独立分支和 worktree | `.worktrees/<task>/` 存在，分支名合规，主工作区未动 |
| 3 | **开 PR** | conventional commit 标题 + 分级标记 + `Closes #N` + 验证证据 | PR 模板必填项完整 |
| 4 | **独立评审** | 全新上下文的 reviewer 审评审包 / diff | 评审结论在 PR 上，逐项有证据，Critical/Important 已处理 |
| 5 | **GitHub Merge** | 按 CI 三判据与分支保护合入 | 所有预期检查成功；GitHub 显示可合并且有权限 |
| 6 | **测试绿才关 Issue** | merge 后本地复跑相关验证 | 关 issue 的评论附命令、退出码或链接 |
| 7 | **写 Journey** | 追加当天节：做了什么 + 产出 | `journey.md` 有当天日期节，产出带 PR/文件位置 |

**纯文档改动**可以跳过第 2、4 步的实现评审，但仍需第 3、5、7 步；改动 `AGENTS.md`、闸门、评审协议时走全流程。

## 2. 分支与 worktree

```bash
git fetch origin --prune
git worktree add ".worktrees/<task>" -b "feat/<issue>-<slug>" origin/main
```

- 分支类型白名单：`feat | fix | docs | chore | refactor | test | perf | ci | build`（真源：`scripts/lib/branch_rules.cjs`）。
- 不在主工作区直接改代码；不在别的 PR 的分支上直接切新分支（栈叠 PR 例外，须在 PR 写明依赖）。
- 多车道由 `scripts/harness/state.cjs dispatch` 自动建独立 worktree 与分支。

## 3. CI 绿的判据

同时成立三条：

1. **没有一条还在跑**：所有 check 的 status 都是 completed。
2. **没有一条不是 SUCCESS**：`FAILURE` / `CANCELLED` / `TIMED_OUT` / `ACTION_REQUIRED` / `SKIPPED` / `NEUTRAL` 都不算绿。
3. **预期检查都出现过**：名单来自 `.workflow.json` 的 `expectedChecks`；看不到某条 ≠ 它通过了。

补充：

- 不认识的检查同样约束第 2 条（所有 run 都不能红）。
- 同名检查以最新且同一 head SHA 的结果为准；重跑会触发新 run，必须重新核对。
- `scripts/harness/ci_check.cjs` 实现了以上三条，并拒绝调用方自报的 `bucket`。

## 4. PR 标题与分级

标题格式：`<type>(<scope>)?: <summary> 【绿|黄|红】`

| 标记 | 含义 | 谁能合 |
|---|---|---|
| **【绿】** | 文档、测试、低风险局部改动；CI 全绿、无冲突、规模可控、正文有证据 | 按既有授权，agent 可合 |
| **【黄】** | 碰核心代码 / 公共接口 / 配置 / 规模较大 / 跨多层 / 正文缺证据 | owner 一句话批准，原文贴进 PR |
| **【红】** | CI 未全绿 / 冲突 / 敏感路径 / 安全隐私鉴权支付数据删除 / 正文没链 issue | 先解除阻塞；只有 owner 能裁定 |

> 机判级别不得低于标题自报；标题写【黄】时不得被工具按【绿】自动放行。  
> 阈值（如 400 行、2 层）只是示例，请按项目在 `docs/delivery-flow.md` 与本机规则中同步定义。

## 5. 合入前检查

- 分支基于实际 PR base 且不落后；冲突预演为空。
- 独立评审绑定当前 head SHA；评审后没有新提交。
- CI 三判据全过；分支保护要求的批准已取得。
- PR 正文含 `Closes #N` / `Refs #N` 与验证证据。
- 满足 [安全与隐私](security-and-privacy.md) 边界。

## 6. Merge 之后

```bash
# 1) 本地与远端一致
git fetch origin --prune
git rev-list --count origin/main..main   # 期望 0（若本地有 main）

# 2) 确认 worktree 无未提交改动再清理
git -C .worktrees/<task> status --porcelain   # 必须为空
git worktree remove .worktrees/<task>
git branch -d <branch>

# 3) 写当天 journey
python .claude/skills/journey-keeper/scripts/add_entry.py journey.md \
  --title "一句话主线" --done "做了什么" --output "#<PR>"
```

**判断「已合并」看内容，不看提交数**：squash merge 后分支仍可能显示领先提交；用三点 diff 或逐文件对象比对确认内容已进入主干。

## 7. `verified` 的三层口径

1. **命令层**：真实运行、退出码为 0。
2. **样本层**：覆盖了声明的边界与至少一条负向用例。
3. **环境层**：写清在哪个平台 / 版本 / 视口跑的；没跑的环境写「未验证」。

只有第一层通过就写「已运行命令，边界未全覆盖」，不要写「已完成可用」。
