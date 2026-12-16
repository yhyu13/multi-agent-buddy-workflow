---
name: git-collaboration
description: 在本仓库做多 Agent 并行开发时的 Git 协作纪律——开工前怎么确认基线、怎么避免文件争用、journey 怎么写、收尾怎么清到零遗留，以及 pre-commit / pre-push / CI 闸门怎么用。准备改代码、开分支、提交、推分支或开 PR 时先读本 skill。
---

# git-collaboration · 多 Agent 并行开发的 Git 纪律

## 何时调

- 准备在本仓库**动代码**（哪怕只改一行）；
- 要开分支、提交、推送、开 PR；
- 发现「改动好像没进主干」「worktree 里东西不见了」「两个 agent 撞了分支 / 文件」；
- 收工前做仓库清理。

**不调**：纯读代码、纯查资料、不落盘的分析。

## 零、先记住三条

1. **同一需求只允许一份实现。** 要写多份的必须抽共享模块，否则并行必漂移。
2. **journey 用日期制，不用全局 Entry 编号。** 用 `.claude/skills/journey-keeper/scripts/add_entry.py` 写入。
3. **未推送的本地提交 = 没到主干。** 它在 CI、评审者、其他 worktree 的视野里都不存在。

## 一、本地与 CI 闸门

| 闸门 | 位置 | 拦什么 |
|---|---|---|
| pre-commit | `.git/hooks/pre-commit` | 分支名不合规 / journey 结构 / 敏感路径入暂存区 |
| pre-push | `.git/hooks/pre-push` | 直推 main / 本地 main 有未推送提交 |
| CI git-gate | `.github/workflows/git-gate.yml` | PR 标题 / 标题分级 / 正文链 issue / journey / 敏感路径 / CRLF |
| Harness | `scripts/harness/` | 车道相交 / 越界 / 评审包夹带 / 指纹 / CI 三判据 |

新克隆先装 hook：

```bash
node scripts/install_git_hooks.cjs
node scripts/install_git_hooks.cjs --check
```

绕法只有一种情况：你清楚后果，并在 PR 正文写明原因。  
「闸门太烦」不是理由——绕多了说明规则该改，而不是该持续绕。

## 二、开工前

```bash
git fetch origin --prune
npm run git:health          # ERROR 必须为 0
git worktree list          # 看谁在哪儿，别进别人的 worktree
```

分支从最新 `origin/main` 切，不从别人的未合分支切：

```bash
git worktree add ".worktrees/<task>" -b "feat/<issue>-<slug>" origin/main
```

开工三问：

| 问题 | 怎么查 |
|---|---|
| 同一需求是不是别的 agent 在做？ | open issue / PR / `git worktree list` |
| 我要改的文件有没有人正在改？ | worktree 列表 + 各 worktree 的 `git status` |
| 今天 journey 写了吗？ | `grep "^### $(date +%F)" journey.md` |

## 三、并行期四条纪律

1. **端口按车道错开**：用环境变量覆盖，不改仓库里的常量。
2. **系统临时目录按车道错开**：`os.tmpdir()` 是机器全局的。
3. **`git add -A` 前先 `git status`**：确认只有本车道的文件。
4. **`git stash` 是全局共享栈**：不要用它抢救并行 worktree 的工作区。

## 四、改生成器不改生成产物

如果某文件是生成产物（HTML、schema、lockfile、report）：

1. 改生成器 / 源数据；
2. 重跑生成命令；
3. 跑校验，确保入库产物 == 当前生成结果；
4. 一起提交。

只改产物会被校验拦下；只改生成器不重跑会漂移。

## 五、收尾：清到零遗留

```bash
git fetch origin --prune
git rev-list --count origin/main..main   # 期望 0（如本地有 main）

# 先确认 worktree 没有未提交改动！
git -C .worktrees/<task> status --porcelain
git worktree remove .worktrees/<task>
git branch -d <branch>

npm run git:health
```

**判断「已合并」看内容，不看提交数**：squash merge 会让分支看起来仍领先 N 个提交，但内容已同。用 `git diff origin/main...<branch>` 或逐文件对象比对确认。

## 六、敏感路径

- 敏感目录在 `.gitignore` 与 `.workflow.json` 的 `sensitivePaths` 双写。
- 密钥、用户数据、私有素材永不入库；缺失时程序必须优雅降级。
- 不要删除仍被其他开放 PR 当作 base 的分支。

## 七、PR 与合入

| 项 | 要求 |
|---|---|
| 标题 | `<type>(<scope>)?: <summary> 【绿\|黄\|红】` |
| 正文 | `Closes #N` / `Refs #N` + 验证证据（命令、退出码、截图） |
| CI | 按 `docs/delivery-flow.md` 的三条判据确认，不以「没看到红」代替 |
| 评审 | 全新上下文、只读、绑定当前 head SHA |
| 合并 | 走 GitHub，不本地 merge，不直推 main |

## 八、何时不调

- 只读浏览代码、查资料、写不入库的分析笔记。
- 项目还没有 `.workflow.json` / 闸门脚本时：先走模板初始化，不假设闸门存在。
