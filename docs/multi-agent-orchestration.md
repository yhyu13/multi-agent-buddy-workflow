# 多 Agent 编排（Harness）

`scripts/harness/` 是一套零依赖 Node 脚本，把并行协作的约束变成**状态机 + 机器闸门**。它不是 agent 运行时，也不调用模型：只负责「什么阶段允许做什么、越界能不能被发现、证据是否齐全」。

## 1. 状态机

```text
init → plan → dispatch → fanin → review → pr → merge → journal
```

- 不可跳步、不可回退（除 `resume` 检测到主干前进时回到 plan）。
- 每次写 `run.json` 递增 `seq`；`run.json` 只由 `state.cjs` 写。
- 四个钩子：`pre-dispatch` / `pre-review` / `pre-merge` / `post-merge`。

## 2. `flow.json`

参考 `.harness/examples/flow.example.json`：

```json
{
  "issue": 42,
  "slug": "add-export",
  "branchType": "feat",
  "packetTemplate": "code",
  "maxLanes": 2,
  "lanes": [
    {
      "id": "lane-api",
      "globs": ["src/api/**"],
      "task": "实现导出接口并补单测",
      "accept": ["命令：npm test -- export", "src/api/export.js:1"],
      "timeoutMs": 1200000
    },
    {
      "id": "lane-docs",
      "globs": ["docs/api/**"],
      "task": "补导出接口文档",
      "accept": ["docs/api/export.md:1"],
      "timeoutMs": 600000
    }
  ],
  "budget": { "tokensUsed": 0, "wallClockMs": 0 }
}
```

校验规则（`scripts/harness/flow_check.cjs`）：

- `maxLanes` 是 1–5 的整数，默认使用 0–2 条，硬上限 5。
- 每条车道必须有唯一 `id`、非空 `globs`、非占位 `task`、至少一条 `accept`。
- 车道 glob 展开后的文件集合必须**两两不相交**（支持 `**` / `*` / `?` 与 `!` 排除）。
- 黑名单 glob 不可被车道覆盖：`journey.md`、`AGENTS.md`、`package.json`、`package-lock.json`、`.github/**`、`.workflow.json`、`scripts/git_gate_check.cjs`。

## 3. 派发 worktree

```bash
node scripts/harness/state.cjs init flow.json .harness/runs/42-add-export.json
node scripts/harness/state.cjs advance .harness/runs/42-add-export.json dispatch
```

`dispatch` 为每条车道创建隔离 worktree：

- 目录：`.worktrees/<issue>-<slug>[-<suffix>]/lanes/<laneId>`
- 分支：`<type>/<issue>-<slug>-<laneId>[-<suffix>]`
- 起点：`run.json` 中冻结的 `baseSha`（init 时的 `origin/main`）
- 幂等：同 issue/slug 重跑不会重复建；撞名或分支不在 base 上会报 `LANE_NAME_COLLISION` / `COLLISION`。

`pre-dispatch` 会校验 `flowCheck`，并对比远端 main：默认只警告；`--remote-check=on` 时不一致阻断；离线或关闭时留下可见警告。

## 4. Worker 结果 `LaneResult`

Worker 完成自己的车道后，把结果写到 JSON，交 Lead 用 `state.cjs lane` 落盘：

```json
{
  "laneId": "lane-api",
  "status": "done",
  "reason": "ok",
  "files": ["src/api/export.js", "src/api/export.test.js"],
  "tests": [
    { "cmd": "npm test -- export", "exit": 0 }
  ],
  "loops": { "hunkRepeats": 0, "cmdRepeats": 0, "retries": 0 },
  "startedAt": "2026-01-01T10:00:00.000Z",
  "endedAt": "2026-01-01T10:12:00.000Z"
}
```

校验：

- `status`：`done | failed | skipped`；`reason`：`ok | budget | loop_detected | test_failed | scope_violation | error`。
- `done` 必须 `reason=ok` 且所有 `tests.exit=0`；测试红还报 `done` 会被拒。
- `files` 必须与 git 实测一致；多报或漏报都会触发 `SELF_REPORT_MISMATCH`。
- 只能在 `dispatch` 阶段记录结果。

`lane_guard.cjs` 还会检查：

- 车道 worktree 的改动是否落在自己的 glob 内（越界 = `scope` 违规）。
- 父工作区是否有无主文件（`orphan`）；共享控制面由 PM 豁免，`foreignGlobs` 可声明其他任务的路径。

## 5. Fan-in 与评审

```bash
# 1) 所有车道 done 后进入 fanin，再推进到 review（先存指纹）
node scripts/harness/state.cjs advance .harness/runs/42-add-export.json fanin
node scripts/harness/fingerprint.cjs > tmp/fp.json
node scripts/harness/state.cjs advance .harness/runs/42-add-export.json review \
  --packet packet.md --packet-template=code --fingerprint tmp/fp.json

# 2) Reviewer 产出 review.json（字段见下），绑定评审包 sha256
node scripts/harness/state.cjs review .harness/runs/42-add-export.json review.json --packet packet.md

# 3) 进入 PR 阶段
node scripts/harness/state.cjs advance .harness/runs/42-add-export.json pr --pr-body pr-body.md
```

`pre-review` 会执行 `packetCheck` + `fingerprint` 存档 + `laneGuard`；任何一项不过停在 `fanin`。  
评审包与三态输出详见 [评审协议](review-protocol.md)。

`review.json` 示例：

```json
{
  "packetSha": "<64 位 sha256，packet_check 同源>",
  "verdict": "pass",
  "items": [
    { "item": "正确性", "state": "通过", "evidence": "命令输出：..." }
  ],
  "round": 1,
  "downgraded": false
}
```

- `verdict`：`pass | doubt | insufficient`；`round` 只能是 1 或 2（复审最多 1 轮）。
- `pass` 要求每一项 `state` 命中`通过|pass|ok`，且 `evidence` 非空。
- `packetSha` 必须与磁盘评审包 sha256 一致；`downgraded` 必须是布尔。

## 6. PR、CI 与 Merge

```bash
# pre-merge 会自动检查：review / laneResults / 评审后指纹 / laneGuard / CI 三判据 / PR 正文链 issue
node scripts/harness/state.cjs advance .harness/runs/42-add-export.json merge \
  --pr 123 --ci-json checks.json --pr-body pr-body.md

# merge 之后：检查 main push run 并写 journey
node scripts/harness/state.cjs advance .harness/runs/42-add-export.json journal \
  --main-runs main-runs.json --journey journey.md
```

`ci_check.cjs` 读取 `.workflow.json` 的 `expectedChecks`（可用 `BUDDY_EXPECTED_CHECKS=a,b` 临时覆盖），按 [CI 三判据](delivery-flow.md#3-ci-绿的判据) 判定；无数据 = `NO_RUNS`，不通过。

## 7. 中断恢复（resume）

```bash
node scripts/harness/state.cjs resume .harness/runs/42-add-export.json
```

- 当前 `origin/main` 与 `baseSha` 相同：从原 stage 继续。
- 主干前进：把旧 `laneResults` 归档到 `stale[]`，清空 review，更新 `baseSha`，移除旧 base 上的车道 worktree 与分支，退回 `plan`。
- 不信任 `run.json` 的地方以 git 为准。

## 8. Stop rules 与预算

- 同一车道连续 2 次循环（相同 hunk / 相同命令重复）或 3 次尝试失败：停止并报 `loop_detected` / `budget`。
- 默认目标是单车道 20 分钟、整刀 90 分钟、复审 ≤1 轮；按项目调整，但写进 flow 或文档。
- 预算不阻断流程，但必须可见：`loops` 与 `budget` 字段会落入 `run.json`。

## 9. 不要拿它做什么

- 不用它替代项目自身的测试框架与 CI。
- 不把多个 agent 塞进同一条车道（文件集合相同 = 必然冲突）。
- 不在 `run.json` 里存密钥或私有数据；它可能被提交或共享。
- 不手工改 `run.json` 绕过闸门；手写证据会被复算拒绝。
