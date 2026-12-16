---
name: multi-agent-orchestrator
description: 当任务需要多条并行车道、worktree 隔离派发、评审包校验、独立评审指纹或 CI 三判据时使用。覆盖 scripts/harness 的状态机（init→plan→dispatch→fanin→review→pr→merge→journal）与每个闸门的命令。触发词：并行、车道、lane、harness、多 agent 拆活、评审包、fan-in。
---

# Multi-Agent Orchestrator

把一次多 Agent 任务变成可验证的状态机。**不知道下一步该跑哪条命令时，先读本 skill。**

## 何时调

- 任务可拆成 2 条以上互不相交的文件集合，想并行推进；
- 需要把并行过程落成可审计的 `run.json`；
- 要给独立 reviewer 构造评审包 / 校验评审前后工作区；
- 要在 merge 前用脚本核对 CI 三判据。

**不调**：单文件小改动、纯问答、只读调研。

## 何时不调

- 没有可判定验收的任务：先把 `accept` 写出来再拆车道；
- 多个 agent 要改同一批文件：应该是串行或先拆模块，不是加车道；
- 项目还没有 `.workflow.json` 或 `scripts/harness/`：先初始化/复制模板。

## 状态机

```text
init → plan → dispatch → fanin → review → pr → merge → journal
```

真实状态只在 `run.json`（默认 `.harness/runs/<date>-<slug>.json`）；不手工编辑它。

## 逐步命令

### 1. 写 flow.json 并校验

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
      "accept": ["命令：npm test -- export", "src/api/export.js:1"]
    }
  ]
}
```

```bash
node scripts/harness/flow_check.cjs flow.json
```

判据：exit 0；`maxLanes` 1–5（默认 0–2）；车道 glob 两两不相交；每条有 `accept`；不碰黑名单（`AGENTS.md` / `journey.md` / `package.json` / `.github/**` / `.workflow.json` / `scripts/git_gate_check.cjs`）。

### 2. init + dispatch

```bash
node scripts/harness/state.cjs init flow.json .harness/runs/<issue>-<slug>.json
node scripts/harness/state.cjs advance .harness/runs/<issue>-<slug>.json dispatch
```

`dispatch` 建 `.worktrees/<issue>-<slug>/lanes/<id>` 与 `<type>/<issue>-<slug>-<laneId>` 分支。  
把 `docs/prompts/lane-worker.md` 与 lane 信息交给 Worker。

### 3. 收 `LaneResult`

Worker 返回 JSON 后，**先亲眼核**：`git status`、实际 diff 文件、验收命令退出码。再：

```bash
node scripts/harness/state.cjs lane .harness/runs/<run>.json lane-result.json
```

`done` 必须 `reason=ok` 且 tests 全 0；`files` 必须与 git 实测一致（多报/漏报都拒）。

### 4. fan-in → review

```bash
node scripts/harness/state.cjs advance .harness/runs/<run>.json fanin
node scripts/harness/fingerprint.cjs > tmp/fp.json
node scripts/harness/state.cjs advance .harness/runs/<run>.json review \
  --packet packet.md --packet-template=code --fingerprint tmp/fp.json
```

评审包格式见 `docs/review-protocol.md`；`packet_check` 禁止结论夹带。  
把 `docs/prompts/independent-reviewer.md` 交给全新上下文 reviewer。

```bash
node scripts/harness/state.cjs review .harness/runs/<run>.json review.json --packet packet.md
node scripts/harness/review_guard.cjs tmp/fp.json
```

评审前后指纹不一致 → 评审作废；`round` 只能 1 或 2；`pass` 必须逐项为「通过」。

### 5. PR → merge → journal

```bash
node scripts/harness/state.cjs advance .harness/runs/<run>.json pr --pr-body pr-body.md
node scripts/harness/state.cjs advance .harness/runs/<run>.json merge \
  --pr 123 --ci-json checks.json --pr-body pr-body.md
node scripts/harness/state.cjs advance .harness/runs/<run>.json journal \
  --main-runs main-runs.json --journey journey.md
```

- `pre-merge` 复算：评审结论、车道全 done、指纹、越界、CI 三判据、PR 链 issue。
- `ci_check` 名单来自 `.workflow.json` 的 `expectedChecks`；空数组 = `NO_RUNS`。
- `post-merge` 看 main push run；红则记录并开修复，不静默放过。

## 中断恢复

```bash
node scripts/harness/state.cjs resume .harness/runs/<run>.json
```

主干前进 → 归档旧结果、清 review、更新 `baseSha`、移除旧 worktree、退回 `plan`。

## 常见坑

- 不要用普通目录冒充 worktree：`lane` 会检查 git worktree 身份。
- 不要改 `run.json` 绕过校验：`pre-merge` 会复算评审与指纹。
- 不要让 worker 自报 `files`：git 实测不一致会拒。
- 不要在评审包里写「已修好 / 结论：通过」：`packet_check` 直接拒绝。
- 不要把评审包模板写反：`code` 与 `design` 不可互换；模板只能在进 review 前设定。
- 文件 glob 相交时，拆文件或串行，不要调大 `maxLanes`。
