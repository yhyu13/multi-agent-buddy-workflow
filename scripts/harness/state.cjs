#!/usr/bin/env node
/**
 * harness/state —— 运行态、stage 状态机、生产写入（字段与流程见 docs/multi-agent-orchestration.md）
 *
 * 四条硬规矩：
 *   1. **run.json 只能由本模块写**（写入口一多，"做到第几步"就有两个真源）。
 *   2. **stage 迁移必须过两道**：钩子（进 dispatch/review/merge/journal）+ 退出条件
 *      （进 fanin/pr 时校验"上一步真的做完了"）。缺输入就抛错，不许静默跳过。
 *   3. **不采信自报**：车道改了哪些文件由 git 实测；评审包绑 sha256；
 *      CI 的 bucket 由自己算，不读调用方给的值。
 *   4. **半成品不算完成**：目录存在但不是有效 worktree → 拒（否则 diff 会别名到父仓）；
 *      `status=done` 但测试非 0 → 拒。
 *
 * stage 顺序（不许跳步、不许回退）：
 *   init → plan → dispatch → fanin → review → pr → merge → journal
 *
 * 用法：
 *   node scripts/harness/state.cjs init <flow.json> [outPath]
 *   node scripts/harness/state.cjs show <run.json>
 *   node scripts/harness/state.cjs advance <run.json> <nextStage> [flags]
 *       flags: --packet <评审包> --packet-template=design|code（须在进 review 前设定）
 *              --fingerprint <指纹.json> --ci-json <checks.json>
 *              --pr <PR号> --main-runs <runs.json> --pr-body <PR正文> --journey <journey.md>
 *              --remote-check=on|off（默认只警告；on=不一致即阻断；off=跳过复核）
 *   node scripts/harness/state.cjs hooks <hookName> <run.json> [flags]
 *   node scripts/harness/state.cjs dispatch <run.json>                 # 落地车道 worktree（幂等）
 *   node scripts/harness/state.cjs lane <run.json> <lane-result.json>  # 落盘 LaneResult
 *   node scripts/harness/state.cjs review <run.json> <review.json> [--packet P]
 *   node scripts/harness/state.cjs resume <run.json>                   # 恢复协议（比对 origin/main）
 * 退出码：0 = 成功；1 = 断言失败（含非法迁移）；2 = 用法/读文件失败
 */
'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { dirname, isAbsolute, relative, resolve } = require('node:path');

const { flowCheck } = require('./flow_check.cjs');
const { laneGuard, laneChangedFiles } = require('./lane_guard.cjs');
const { packetCheck, STANDARDS_TEMPLATES } = require('./packet_check.cjs');
const { reviewGuard } = require('./review_guard.cjs');
const { fingerprint } = require('./fingerprint.cjs');
const { evaluateCiRuns, fetchCiRuns } = require('./ci_check.cjs');
const { BRANCH_TYPES, deriveBranch, isValidBranch, branchSlug, laneNamespace } = require('../lib/branch_rules.cjs');

/** 评审包模板的合法值 = packet_check 认识的模板（一份实现，不在这里另开白名单） */
const PACKET_TEMPLATES = Object.keys(STANDARDS_TEMPLATES);

/** 模板只能在**进入 review 之前**设定：评审后改它 = 事后改判据 */
const TEMPLATE_SETTABLE_STAGES = ['init', 'plan', 'dispatch', 'fanin'];

const STAGES = ['init', 'plan', 'dispatch', 'fanin', 'review', 'pr', 'merge', 'journal'];
const NEXT = {
  init: 'plan',
  plan: 'dispatch',
  dispatch: 'fanin',
  fanin: 'review',
  review: 'pr',
  pr: 'merge',
  merge: 'journal',
  journal: null,
};

/** 进入某个 stage 之前必须跑哪个钩子 */
const STAGE_HOOK = {
  dispatch: 'pre-dispatch',
  review: 'pre-review',
  merge: 'pre-merge',
  journal: 'post-merge',
};

/** 车道结果与评审结论的枚举值（真源在代码，文档只做说明） */
const LANE_STATUS = ['done', 'failed', 'skipped'];
const LANE_REASON = ['ok', 'budget', 'loop_detected', 'test_failed', 'scope_violation', 'error'];
const VERDICTS = ['pass', 'doubt', 'insufficient'];
const MAX_REVIEW_ROUND = 2; // 复审 ≤1 轮 → 总轮次 ≤2
/** 只有当 state 命中这个白名单，才允许算"通过"（黑名单会漏掉"无法验证""部分通过"） */
const PASS_ITEM_RE = /^(通过|pass|ok)$/i;
/** 记录车道结果只允许在 dispatch（再往后就是改写历史） */
const LANE_RECORD_STAGES = ['dispatch'];

class GateError extends Error {
  constructor(code, message, repro = '') {
    super(message);
    this.code = code;
    this.repro = repro;
  }
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch {
    return null;
  }
}

const today = () => new Date().toISOString().slice(0, 10);

function defaultRunPath(slug, cwd) {
  return resolve(cwd, '.harness', 'runs', `${today()}-${slug || 'unknown'}.json`);
}

/** 读取项目配置的主分支名（缺省 main） */
function configuredMainBranch(cwd) {
  let dir = resolve(cwd);
  for (let i = 0; i < 5; i += 1) {
    const p = resolve(dir, '.workflow.json');
    if (existsSync(p)) {
      try {
        const cfg = JSON.parse(readFileSync(p, 'utf8'));
        if (typeof cfg.mainBranch === 'string' && /^[A-Za-z0-9._/-]+$/.test(cfg.mainBranch)) return cfg.mainBranch;
      } catch { /* fall through */ }
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'main';
}

/** 起点：优先 origin/<mainBranch>，无远端 ref 时退回 HEAD */
function resolveBaseSha(cwd) {
  const main = configuredMainBranch(cwd);
  return git(cwd, ['rev-parse', 'origin/' + main]) || git(cwd, ['rev-parse', 'HEAD']);
}

/**
 * 远端 main 的**权威** sha。返回 `{ sha }` 或 `{ error }`（不抛）。
 *
 * 本地 origin/<mainBranch> 只是引用缓存，可能被 fetch 行为拨回旧值；
 * baseSha 是所有车道的起点——起点错了，整条刀都在错的基础上做。
 */
function remoteMainSha(cwd) {
  try {
    const main = configuredMainBranch(cwd);
    const out = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/' + main], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
    const sha = (out.split(/\s+/)[0] || '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) return { error: `ls-remote 输出无法解析：${JSON.stringify(out.slice(0, 80))}` };
    return { sha };
  } catch (e) {
    return { error: e.message };
  }
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function isIso(s) {
  return typeof s === 'string' && /\d{4}-\d{2}-\d{2}T/.test(s) && !Number.isNaN(Date.parse(s));
}

/** 集合比较用 JSON（`join('\n')` 会把"含换行的文件名"与"两个文件"判成相等） */
const keyOf = (arr) => JSON.stringify([...new Set(arr)].sort());
const diffSets = (a, b) => a.filter((x) => !b.includes(x));
const normPath = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 目录是不是**本车道**的 worktree（不是任意同名目录） */
function isWorktreeOf(cwd, rel) {
  const top = git(cwd, ['-C', rel, 'rev-parse', '--show-toplevel']);
  if (!top) return false;
  return normPath(resolve(cwd, top)) === normPath(resolve(cwd, rel));
}

/** 车道 worktree 当前所在分支（取不到返回 null） */
function worktreeBranch(cwd, rel) {
  return git(cwd, ['-C', rel, 'rev-parse', '--abbrev-ref', 'HEAD']);
}

/** `rel` 的 HEAD 是否包含 base（base 是 HEAD 的祖先或相等）——用退出码判，不解析输出 */
function isDescendantOf(cwd, rel, base) {
  try {
    execFileSync('git', ['-C', rel, 'merge-base', '--is-ancestor', base, 'HEAD'], {
      cwd, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return true;
  } catch {
    return false;
  }
}

/** 从 flow 建 RunState */
function createRun(flow, cwd) {
  const baseSha = resolveBaseSha(cwd);
  if (!baseSha) throw new GateError('NOT_A_REPO', `不是 git 仓库：${cwd}`);

  // issue 是**命名空间的一部分**：slug 只是名字，不携带 run 身份，两个不同 issue 同 slug 必撞。
  // 严格校验：只接受**数字**或**纯十进制数字字符串**。
  // 不能用 Number() 直接转换——它会放行 `true→1` / `'0x1f'→31` / `[126]→126`，
  // 静默落进**别人的 issue 命名空间**（第一轮评审实测）。
  const rawIssue = flow.issue;
  const issue = typeof rawIssue === 'number'
    ? rawIssue
    : (typeof rawIssue === 'string' && /^[1-9]\d*$/.test(rawIssue.trim()) ? Number(rawIssue.trim()) : NaN);
  if (!Number.isInteger(issue) || issue <= 0) {
    throw new GateError(
      'BAD_ISSUE',
      `flow.issue 必须是正整数（数字或纯十进制数字字符串，不带 0x/空格/单位）：${JSON.stringify(rawIssue)}`,
      '见 docs/multi-agent-orchestration.md',
    );
  }

  // 分支类型必须落在闸门白名单里。非法值**不猜**——猜成 feat 等于偷偷改用户意图
  const branchType = flow.branchType || 'feat';
  if (!BRANCH_TYPES.includes(branchType)) {
    throw new GateError(
      'BAD_BRANCH_TYPE',
      `branchType 非法：${JSON.stringify(branchType)}（合法：${BRANCH_TYPES.join('|')}）`,
      '见 scripts/lib/branch_rules.cjs',
    );
  }

  // 评审包模板是**影响判定结果**的输入，必须落在 run.json（否则 pre-merge 无法复算）
  const packetTemplate = flow.packetTemplate || 'design';
  if (!PACKET_TEMPLATES.includes(packetTemplate)) {
    throw new GateError(
      'BAD_PACKET_TEMPLATE',
      `packetTemplate 非法：${JSON.stringify(packetTemplate)}（合法：${PACKET_TEMPLATES.join('|')}）`,
      'node scripts/harness/packet_check.cjs <包> --template=design|code',
    );
  }

  const lanes = (flow.lanes || []).map((l) => {
    let branch;
    try {
      branch = deriveBranch({ type: branchType, issue, slug: flow.slug, laneId: l.id, suffix: flow.branchSuffix });
    } catch (e) {
      // deriveBranch 抛的是普通 Error（纯函数不依赖 state）；这里统一翻译成带 code 的 GateError，
      // 否则 CLI 只能打印 message、拿不到可判定的错误码（第 2 轮评审实测 e.code === undefined）
      throw new GateError('BAD_BRANCH_NAME', e.message, '见 scripts/lib/branch_rules.cjs');
    }
    // 派生完再自检一次：防的是「共享模块被改坏」——生成器与闸门必须是同一判据
    if (!isValidBranch(branch)) {
      throw new GateError('BAD_BRANCH_NAME', `派生出的分支名不合闸门规范：${branch}`, '见 scripts/lib/branch_rules.cjs');
    }
    return {
      id: l.id,
      globs: l.globs || [],
      task: l.task,
      accept: l.accept || [],
      timeoutMs: l.timeoutMs || 1_200_000,
      // 路径与分支**同源**：都走 `laneNamespace`（唯一出处）。
      // 两处各算一遍就会漂——suffix 只进分支不进目录时，「用 suffix 并存两条车道」就是假的（评审实测）
      worktree: `.worktrees/${laneNamespace({ issue, slug: flow.slug, suffix: flow.branchSuffix })}/lanes/${branchSlug(l.id)}`,
      branch,
    };
  });
  return {
    issue,
    slug: flow.slug,
    baseSha,
    stage: 'init',
    maxLanes: flow.maxLanes,
    packetTemplate,
    foreignGlobs: Array.isArray(flow.foreignGlobs) ? flow.foreignGlobs : [],
    lanes,
    laneResults: [],
    review: null,
    stale: [],
    budget: { tokensUsed: 0, wallClockMs: 0 },
    counters: { cacheEligibleReviews: 0, reviewsDowngraded: 0 },
    seq: 0,
    updatedAt: new Date().toISOString(),
  };
}

function writeRun(state, path) {
  if (!path) throw new GateError('MISSING_RUN_PATH', '写 run.json 必须给明确路径（不允许静默落到默认位置）');
  const s = { ...state, seq: (state.seq || 0) + 1, updatedAt: new Date().toISOString() };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return s;
}

function readRun(path) {
  const s = JSON.parse(readFileSync(resolve(path), 'utf8'));
  if (!s || typeof s !== 'object' || Array.isArray(s)) {
    throw new GateError('BAD_RUN_JSON', `run.json 不是对象：${path}`);
  }
  return s;
}

/* ---------------------------------------------------------------- 生产写入：dispatch 落地 */

function defaultAddWorktree(cwd, lane, baseSha) {
  try {
    execFileSync('git', ['worktree', 'add', '-b', lane.branch, lane.worktree, baseSha], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, stderr: ((e.stderr || '') + (e.message || '')).toString().trim().slice(0, 300) };
  }
}

function removeWorktreeQuiet(cwd, lane) {
  let didRemove = false;
  try { execFileSync('git', ['worktree', 'remove', '--force', lane.worktree], { cwd, stdio: 'ignore' }); didRemove = true; } catch { /* 尽力 */ }
  try { execFileSync('git', ['branch', '-D', lane.branch], { cwd, stdio: 'ignore' }); } catch { /* 尽力 */ }
  try { execFileSync('git', ['worktree', 'prune'], { cwd, stdio: 'ignore' }); } catch { /* 尽力 */ }
  // git 不认的"半残目录"（空目录/非 worktree）要手动清，否则下次 dispatch 会把它当已存在。
  // 只在 `.worktrees/` 下动手——这是车道自己的目录，别的地方一律不碰。
  const base = resolve(cwd, '.worktrees');
  const abs = resolve(cwd, lane.worktree);
  const inside = relative(base, abs);
  // 必须同时满足：不是 `..` 开头、不是绝对路径、且不在 base 本身。
  // 只看字符串前缀会被 `.worktrees/x/lanes/../../../../evil` 绕过（评审 R1 实测）。
  const contained = inside && !inside.startsWith('..') && !isAbsolute(inside);
  if (contained && existsSync(abs)) {
    try { require('node:fs').rmSync(abs, { recursive: true, force: true }); didRemove = true; } catch { /* 尽力 */ }
  }
  return didRemove;
}

/**
 * 把每个车道的 worktree 真正建出来。幂等：**且必须是有效 worktree**才跳过
 * （评审 R1：`existsSync` 当判据时，一个空目录会被当成已建好，随后 `git diff` 别名到父仓，
 *  于是"从未跑过的车道"可以照抄父工作区的改动记为 done）。
 * 任一条失败 → 回滚本次已建的，再抛 DISPATCH_FAILED（不留半成品）。
 * @param {object} state
 * @param {{cwd?:string, addWorktree?:Function, verifyWorktree?:Function}} [ctx]
 */
function dispatchLanes(state, ctx = {}) {
  const cwd = ctx.cwd || process.cwd();
  const add = ctx.addWorktree || defaultAddWorktree;
  const verify = ctx.verifyWorktree || ((rel) => isWorktreeOf(cwd, rel));
  // 三条 git 事实（都可注入，测试不碰真仓库）
  const readBranch = ctx.worktreeBranch || ((rel) => worktreeBranch(cwd, rel));
  const descendant = ctx.isDescendant || ((rel, base) => isDescendantOf(cwd, rel, base));
  // 返回 'local' / 'remote' / false：远程已有同名分支时本地新建会与它分叉，冲突被推迟到 push 才暴露
  const branchTaken = ctx.branchExists || ((br) => {
    if (git(cwd, ['rev-parse', '--verify', `refs/heads/${br}`])) return 'local';
    if (git(cwd, ['rev-parse', '--verify', `refs/remotes/origin/${br}`])) return 'remote';
    return false;
  });
  const created = [];
  const existed = [];
  const failed = [];
  const collide = (laneId, msg) => failed.push({ laneId, stderr: `LANE_NAME_COLLISION：${msg}`, collision: true });

  for (const lane of state.lanes || []) {
    if (!lane.worktree || !lane.branch) {
      failed.push({ laneId: lane.id, stderr: '缺 worktree / branch 派生字段（应由 createRun 生成）' });
      continue;
    }
    if (existsSync(resolve(cwd, lane.worktree))) {
      if (!verify(lane.worktree)) {
        failed.push({ laneId: lane.id, stderr: `目录已存在但不是有效 worktree：${lane.worktree}（半残目录会让 git diff 别名到父仓）` });
        continue;
      }
      // 幂等 ≠ 见到目录就跳过：必须证明**这个 worktree 是本 run 的**。
      // 只查「是有效 worktree」时，别人的车道会被当成本 run 已建好，后续 diff 量到别人的改动
      const actual = readBranch(lane.worktree);
      if (actual !== lane.branch) {
        // detached HEAD 时 `--abbrev-ref HEAD` 返回字面量 HEAD，直接显示会让人以为有个叫 HEAD 的分支
        const shown = actual === 'HEAD' ? 'detached HEAD' : actual;
        collide(lane.id, `目录 ${lane.worktree} 已被别的 run 占用（实际分支 ${shown}，期望 ${lane.branch}）`);
        continue;
      }
      if (!descendant(lane.worktree, state.baseSha)) {
        collide(lane.id, `${lane.worktree} 的 HEAD 不在 baseSha ${String(state.baseSha).slice(0, 8)} 之上（别的 run 或残留）`);
        continue;
      }
      existed.push(lane.id);
      continue;
    }
    // 目录不在但分支已存在：上一条刀的残留，或别的 run 正占着这个分支名
    const taken = branchTaken(lane.branch);
    if (taken) {
      const where = taken === 'remote'
        ? '**远程**（本地新建会与它分叉，冲突被推迟到 push 才暴露；先删远程分支或用 suffix）'
        : '本地';
      collide(lane.id, `分支 ${lane.branch} 已存在于${where}但目录不在（先清掉，或用 flow.branchSuffix 区分）`);
      continue;
    }
    let r;
    try {
      r = add(cwd, lane, state.baseSha);
    } catch (e) {
      r = { ok: false, stderr: (e && e.message) || String(e) };
    }
    if (!r || r.ok !== true) {
      failed.push({ laneId: lane.id, stderr: (r && r.stderr) || '未知错误' });
      continue;
    }
    created.push(lane);
  }

  if (failed.length) {
    for (const lane of created) removeWorktreeQuiet(cwd, lane); // 回滚，不留半成品
    const code = failed.some((f) => f.collision) ? 'LANE_NAME_COLLISION' : 'DISPATCH_FAILED';
    throw new GateError(
      code,
      `${failed.length} 条车道建失败（已回滚本次新建的 ${created.length} 条）：${failed.map((f) => `${f.laneId}(${f.stderr})`).join('; ')}`,
      code === 'LANE_NAME_COLLISION' ? 'git worktree list && git branch --list "*/<laneId>*"' : 'git worktree list',
    );
  }
  return { created: created.map((l) => l.id), existed, rolledBack: [] };
}

/**
 * 落盘一条 LaneResult。四条硬校验：
 *   - 只能在 `dispatch` 阶段记（再往后就是改写历史）
 *   - `status=done` 时 `tests` 必须全 0 退出（否则叫 done 是撒谎）
 *   - `files` 必须与 git 实测一致（多报/漏报都拒）
 *   - 同签名重复记录 → 幂等返回（幂等键 `{issue}-{slug}-{laneId}` 的实现面）
 * @param {{path:string, laneChangedFiles?:Function}} ctx
 */
function recordLaneResult(state, result, ctx = {}) {
  if (!ctx.path) throw new GateError('MISSING_RUN_PATH', 'recordLaneResult 必须显式给 ctx.path');
  if (!LANE_RECORD_STAGES.includes(state.stage)) {
    throw new GateError('BAD_STAGE_FOR_LANE_RESULT',
      `只能在 ${LANE_RECORD_STAGES.join('/')} 阶段记车道结果（当前 ${state.stage}）`,
      'node scripts/harness/state.cjs show <run.json>');
  }

  const lane = (state.lanes || []).find((l) => l.id === (result && result.laneId));
  if (!lane) throw new GateError('BAD_LANE_RESULT', `未知 laneId：${JSON.stringify(result && result.laneId)}`);

  const problems = [];
  if (!LANE_STATUS.includes(result.status)) problems.push(`status 非法：${JSON.stringify(result.status)}（合法 ${LANE_STATUS.join('/')}）`);
  if (!LANE_REASON.includes(result.reason)) problems.push(`reason 非法：${JSON.stringify(result.reason)}（合法 ${LANE_REASON.join('/')}）`);
  if (!Array.isArray(result.files) || result.files.some((f) => typeof f !== 'string')) problems.push('files 必须是字符串数组');
  else if (new Set(result.files).size !== result.files.length) problems.push('files 不能有重复项（重复 = 凑数）');
  if (result.tests !== undefined) {
    if (!Array.isArray(result.tests) || result.tests.some((t) => !t || typeof t.cmd !== 'string' || typeof t.exit !== 'number')) {
      problems.push('tests 必须是 {cmd:string, exit:number}[]');
    }
  }
  const loops = result.loops || {};
  for (const k of ['hunkRepeats', 'cmdRepeats', 'retries']) {
    const v = loops[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) problems.push(`loops.${k} 必须是 ≥0 的整数（收到 ${JSON.stringify(v)}）`);
  }
  if (!isIso(result.startedAt) || !isIso(result.endedAt)) {
    problems.push('startedAt / endedAt 必须是 ISO 8601 时间');
  } else if (Date.parse(result.endedAt) <= Date.parse(result.startedAt)) {
    problems.push('endedAt 必须晚于 startedAt（零时长/倒流都不算跑过）');
  }
  if (result.status === 'done' && result.reason !== 'ok') problems.push('status=done 时 reason 必须是 ok');
  if (result.status !== 'done' && result.reason === 'ok') problems.push('status≠done 时 reason 不能是 ok');

  // done 但测试红 → 撒谎（评审 R1：只校验 shape 时 status=done + tests.exit=1 能过）
  if (result.status === 'done') {
    const red = (result.tests || []).filter((t) => t.exit !== 0);
    if (red.length) problems.push(`status=done 但 tests 有非 0 退出码：${red.map((t) => `${t.cmd}:${t.exit}`).join('; ')}（应记 status=failed / reason=test_failed）`);
  }
  if (problems.length) throw new GateError('BAD_LANE_RESULT', `车道结果不合规：${problems.join('; ')}`, '见docs/multi-agent-orchestration.md');

  // 不采信自报：实测一次（注入函数允许返回 string[] 或 {error,files}）
  let measured;
  if (ctx.laneChangedFiles) {
    const r = ctx.laneChangedFiles(lane);
    if (r && typeof r === 'object' && !Array.isArray(r)) {
      if (r.error) throw new GateError('LANE_WORKTREE_MISSING', String(r.error), 'node scripts/harness/state.cjs dispatch <run.json>');
      measured = r.files;
    } else {
      measured = r;
    }
  } else {
    // 生产路径：**先证明这是有效 worktree**。仓库内任意普通目录上跑 `git diff` 不会报错，
    // 量到的是父工作区的改动——那等于让"从未跑过的车道"照抄父仓 diff 记为 done（评审实测）。
    if (!isWorktreeOf(ctx.cwd || process.cwd(), lane.worktree)) {
      throw new GateError('LANE_WORKTREE_MISSING',
        `车道 ${lane.id} 的目录不是有效 worktree（或不存在）：${lane.worktree}`,
        'node scripts/harness/state.cjs dispatch <run.json>');
    }
    const r = laneChangedFiles(lane, state.baseSha);
    if (r.error) throw new GateError('LANE_WORKTREE_MISSING', r.error, 'node scripts/harness/state.cjs dispatch <run.json>');
    measured = r.files;
  }
  const self = [...new Set(result.files)].sort();
  const real = [...new Set(measured || [])].sort();
  if (keyOf(self) !== keyOf(real)) {
    throw new GateError(
      'SELF_REPORT_MISMATCH',
      `车道 ${lane.id} 自报与 git 实测不一致：多报 [${diffSets(self, real).join(', ')}]，漏报 [${diffSets(real, self).join(', ')}]`,
      'node scripts/harness/lane_guard.cjs <run.json>',
    );
  }

  const record = {
    laneId: lane.id,
    status: result.status,
    reason: result.reason,
    files: real,
    tests: result.tests || [],
    loops: { hunkRepeats: loops.hunkRepeats, cmdRepeats: loops.cmdRepeats, retries: loops.retries },
    startedAt: result.startedAt,
    endedAt: result.endedAt,
  };

  // 幂等：同车道同签名 → 不重写（seq 不动），实现"重复派发不重跑"
  const prev = (state.laneResults || []).find((r) => r.laneId === lane.id);
  if (prev && prev.status === record.status && prev.reason === record.reason && keyOf(prev.files) === keyOf(record.files)) {
    return state;
  }

  const laneResults = (state.laneResults || []).filter((r) => r.laneId !== lane.id).concat(record);
  return writeRun({ ...state, laneResults }, ctx.path);
}

/**
 * 落盘评审结论。五条自洽：
 *   ① 逐项不能为空、不能重名、不能空名（"零项通过"= 没逐项审）
 *   ② verdict=pass 时每一项的 state 必须命中"通过"**白名单**（黑名单会漏"无法验证""部分通过"）
 *   ③ packetSha 必须与文件 sha256 一致（防"审旧包、结论贴新包"）
 *   ④ round ≤2 且不许倒退（旧轮不能覆盖新轮）
 *   ⑤ downgraded 计数
 * @param {{path:string, packetPath?:string}} ctx
 */
function recordReview(state, review, ctx = {}) {
  if (!ctx.path) throw new GateError('MISSING_RUN_PATH', 'recordReview 必须显式给 ctx.path');
  if (!review || typeof review !== 'object' || Array.isArray(review)) {
    throw new GateError('BAD_REVIEW', 'review 必须是对象');
  }

  const problems = [];
  if (typeof review.packetSha !== 'string' || !/^[0-9a-f]{64}$/i.test(review.packetSha)) {
    problems.push('packetSha 必须是 64 位 hex（评审包 sha256）');
  }
  if (!VERDICTS.includes(review.verdict)) problems.push(`verdict 非法：${JSON.stringify(review.verdict)}（合法 ${VERDICTS.join('/')}）`);

  if (!Array.isArray(review.items) || review.items.length === 0) {
    problems.push('items 不能为空：零项通过等于没逐项审');
  } else {
    const names = review.items.map((i) => (i && typeof i.item === 'string' ? i.item.trim() : ''));
    if (names.some((n) => !n)) problems.push('items[].item 不能为空');
    if (new Set(names).size !== names.length) problems.push('items[].item 不能重复（重复项 = 凑数）');
    if (review.items.some((i) => !i || typeof i.state !== 'string' || !i.state.trim())) problems.push('items[].state 必须是非空字符串');
    if (review.items.some((i) => typeof i.evidence !== 'string')) problems.push('items[].evidence 必须是字符串');
    const noEvidence = review.items.filter((i) => typeof i.evidence === 'string' && !i.evidence.trim());
    if (noEvidence.length) problems.push(`${noEvidence.length} 项 evidence 为空（"逐项通过"必须带证据）：${noEvidence.map((i) => i.item).join('; ')}`);
    if (review.verdict === 'pass') {
      const notPass = review.items.filter((i) => !PASS_ITEM_RE.test(String(i.state).trim()));
      if (notPass.length) {
        problems.push(`verdict=pass 但 ${notPass.length} 项不是"通过"：${notPass.map((i) => `${i.item}=${i.state}`).join('; ')}`);
      }
    }
  }

  if (typeof review.round !== 'number' || !Number.isInteger(review.round) || review.round < 1) {
    problems.push('round 必须是 ≥1 的整数');
  } else if (review.round > MAX_REVIEW_ROUND) {
    problems.push(`round=${review.round} 超过上限 ${MAX_REVIEW_ROUND}`);
  } else if (state.review && typeof state.review.round === 'number' && review.round <= state.review.round) {
    // 严格递增：同轮重记也要拒——否则 doubt(round 2) 能被 pass(round 2) 原地翻案（评审 R3 实测）
    problems.push(`round 必须严格递增（已记到第 ${state.review.round} 轮，收到第 ${review.round} 轮）`);
  }
  if (typeof review.downgraded !== 'boolean') problems.push('downgraded 必须是布尔');
  if (problems.length) throw new GateError('BAD_REVIEW', `评审结论不合规：${problems.join('; ')}`, '见docs/multi-agent-orchestration.md');

  // 包版本绑定
  if (ctx.packetPath) {
    const actual = sha256File(resolve(ctx.packetPath));
    if (actual !== review.packetSha.toLowerCase()) {
      throw new GateError(
        'PACKET_SHA_MISMATCH',
        `评审包已被换过：文件 sha256=${actual.slice(0, 12)}…，结论绑的是 ${review.packetSha.slice(0, 12)}…`,
        `sha256sum ${ctx.packetPath}`,
      );
    }
  }

  const counters = { ...(state.counters || { cacheEligibleReviews: 0, reviewsDowngraded: 0 }) };
  if (review.downgraded) counters.reviewsDowngraded = (counters.reviewsDowngraded || 0) + 1;

  const stored = {
    packetSha: review.packetSha.toLowerCase(),
    packetTemplate: state.packetTemplate || 'design',
    verdict: review.verdict,
    items: review.items.map((i) => ({ item: i.item, state: i.state, evidence: i.evidence })),
    round: review.round,
    downgraded: review.downgraded,
  };
  return writeRun({ ...state, review: stored, counters }, ctx.path);
}

/**
 * 恢复协议：比对 **origin/main** 与 baseSha（不是 HEAD——刀分支上 HEAD 本来就 ≠ origin/main）。
 * 一致 → 从记录的 stage 继续；不一致 → 归档 laneResults 到 stale[]、回 plan、清 review、
 * 更新 baseSha、**移除旧 base 上的车道 worktree 与分支**。
 * 为什么移除：旧 worktree 停在旧 base 上，`diff 新base..HEAD` 会变成"main 自己的差集"，
 * 于是车道看起来改了别人的文件（评审 R1 实测：4 个 base 变更文件被当成车道产出）。
 * @returns {{state:object, action:'resume'|'rebase_detected', archived:number, removed:string[]}}
 */
function resumeRun(path, ctx = {}) {
  const cwd = ctx.cwd || process.cwd();
  const state = readRun(path);
  // `ctx.currentMain` 是给调用方/测试的显式覆盖（生产不传 → 读 git）。
  // 为什么需要：CI 是 `fetch-depth: 1` 的浅克隆，历史里只有一个 commit，
  // 无法"造一个更旧的 origin/main"来测 rebase 分支（浅克隆里只有一个 commit）。
  const current = ctx.currentMain || resolveBaseSha(cwd);
  if (!current) throw new GateError('NOT_A_REPO', `不是 git 仓库：${cwd}`);
  if (!/^[0-9a-f]{7,40}$/i.test(String(current))) {
    throw new GateError('BAD_BASE_SHA', `currentMain 不是合法 sha：${JSON.stringify(current)}`);
  }

  if (current === state.baseSha) {
    return { state, action: 'resume', archived: 0, removed: [] };
  }
  const archived = Array.isArray(state.laneResults) ? state.laneResults : [];
  const removed = [];
  for (const lane of state.lanes || []) {
    if (!lane.worktree || !existsSync(resolve(cwd, lane.worktree))) continue;
    if (removeWorktreeQuiet(cwd, lane)) removed.push(lane.id);
  }

  const next = {
    ...state,
    baseSha: current,
    stage: 'plan',
    laneResults: [],
    review: null,
    // 旧 base 上消耗的预算不该带到新 base（counters 是跨刀观测值，保留）
    budget: { tokensUsed: 0, wallClockMs: 0 },
    stale: [...(state.stale || []), ...archived],
  };
  return { state: writeRun(next, path), action: 'rebase_detected', archived: archived.length, removed };
}

/**
 * stage **退出条件**：进这个 stage 之前，上一步必须真的做完了。
 * 只有机器可判的才放进来；不可判的写在文档里并标注"未强制"。
 */
function assertStageExit(state, next, ctx = {}) {
  const cwd = ctx.cwd || process.cwd();

  if (next === 'fanin') {
    const missing = (state.lanes || []).filter((l) => !(state.laneResults || []).some((r) => r.laneId === l.id));
    if (missing.length) {
      throw new GateError('MISSING_LANE_RESULTS',
        `还有 ${missing.length} 条车道没有 LaneResult：${missing.map((l) => l.id).join(', ')}`,
        'node scripts/harness/state.cjs lane <run.json> <result.json>');
    }
    return;
  }

  if (next === 'pr') {
    if (!state.review || state.review.verdict !== 'pass') {
      throw new GateError('REVIEW_NOT_PASS',
        `review 阶段结束时评审结论必须是 pass（当前 ${state.review ? state.review.verdict : '无评审'}）`,
        'node scripts/harness/state.cjs review <run.json> <review.json>');
    }
    if (ctx.fingerprintBefore) {
      const g = reviewGuard(ctx.fingerprintBefore, cwd);
      if (!g.ok) throw new GateError('REVIEW_DIRTY', `评审后工作区变了：${g.changed.join(', ') || '(内容变更)'}`, 'git status --porcelain');
    }
    return;
  }
}

/**
 * 唯一写 stage 的入口。ctx 必须含 path；进入带钩子的 stage 必须提供钩子输入。
 * ctx: { path, cwd, packetPath, fingerprintBefore, ciRuns, pr, ghExec, laneGuardRunner,
 *        addWorktree, verifyWorktree, laneChangedFiles, mainRuns, prBody, journeyPath }
 */
function advanceStage(state, next, ctx = {}) {
  if (!ctx || !ctx.path) {
    throw new GateError('MISSING_RUN_PATH', 'advanceStage 必须显式给 ctx.path（防止写到默认位置、出现第二个真源）');
  }
  const expected = NEXT[state.stage];
  if (!STAGES.includes(next)) {
    throw new GateError('BAD_STAGE', `未知 stage：${next}（合法值 ${STAGES.join(' / ')}）`);
  }
  if (next !== expected) {
    throw new GateError(
      'BAD_STAGE_TRANSITION',
      `不允许 ${state.stage} → ${next}；下一个只能是 ${expected || '(已是最后一 stage)'}`,
      'node scripts/harness/state.cjs show <run.json>',
    );
  }

  // 显式传入的评审模板覆盖 run.json，并**落盘**——pre-merge 复算必须读到同一值
  let effState = state;
  if (ctx.packetTemplate !== undefined) {
    if (!PACKET_TEMPLATES.includes(ctx.packetTemplate)) {
      throw new GateError(
        'BAD_PACKET_TEMPLATE',
        `--packet-template 非法：${JSON.stringify(ctx.packetTemplate)}（合法：${PACKET_TEMPLATES.join('|')}）`,
        'node scripts/harness/packet_check.cjs <包> --template=design|code',
      );
    }
    // 评审之后再改模板 = 事后改判据（评审实测：早期实现无阶段限制，review→pr 也能改写）
    if (!TEMPLATE_SETTABLE_STAGES.includes(state.stage)) {
      throw new GateError(
        'TEMPLATE_LOCKED',
        `评审模板只能在进入 review 之前设定（当前 stage=${state.stage}）——改它等于事后改判据`,
        'node scripts/harness/state.cjs show <run.json>',
      );
    }
    effState = { ...state, packetTemplate: ctx.packetTemplate };
  }

  assertStageExit(effState, next, ctx);
  const hook = STAGE_HOOK[next];
  const hookResult = hook ? assertHook(hook, effState, ctx) : null;
  // 钩子的降级警告必须让操作者看见：静默降级 = 假绿（"起点未经核实" 不能只躺在返回值里）
  for (const w of (hookResult && hookResult.warnings) || []) console.warn(`! ${w}`);

  // 进 dispatch 才真正落地车道 worktree（钩子先过，避免"没资格派活却建了一堆目录"）
  if (next === 'dispatch') dispatchLanes(effState, ctx);

  return writeRun({ ...effState, stage: next }, ctx.path);
}

/**
 * 评审结论的**形状**是否还满足写入时的约束（pre-merge 复算用）。
 * 为什么复算：`run.json` 是本地文件，手写/被改过的 review 不会经过 `recordReview`。
 * 只在写入侧校验等于「只防君子」——评审 R3 实测：`evidence:''` 手写进去 pre-merge 照样放行。
 * @returns {string[]} 问题清单（空数组 = 合规）
 */
function reviewShapeProblems(review, state) {
  const p = [];
  if (!review || typeof review !== 'object') return ['没有评审结论'];
  if (!VERDICTS.includes(review.verdict)) p.push(`verdict 非法：${JSON.stringify(review.verdict)}`);
  if (!Array.isArray(review.items) || review.items.length === 0) p.push('items 为空（零项通过 = 没逐项审）');
  else {
    if (review.items.some((i) => !i || typeof i.item !== 'string' || !i.item.trim())) p.push('items[].item 有空名');
    if (review.items.some((i) => typeof i.state !== 'string' || !i.state.trim())) p.push('items[].state 有空值');
    if (review.items.some((i) => typeof i.evidence !== 'string' || !i.evidence.trim())) p.push('items[].evidence 有空值');
    if (review.verdict === 'pass') {
      const notPass = review.items.filter((i) => !PASS_ITEM_RE.test(String(i.state).trim()));
      if (notPass.length) p.push(`${notPass.length} 项不是「通过」：${notPass.map((i) => `${i.item}=${i.state}`).join('; ')}`);
    }
  }
  if (typeof review.round !== 'number' || !Number.isInteger(review.round) || review.round < 1 || review.round > MAX_REVIEW_ROUND) {
    p.push(`round 非法：${JSON.stringify(review.round)}（应为 1..${MAX_REVIEW_ROUND} 的整数）`);
  }
  if (typeof review.downgraded !== 'boolean') p.push('downgraded 非布尔');
  // 模板被事后改过 = 判据变了却没留痕（评审实测：早期实现无阶段限制，评审后仍能改写 run.json）
  const usedTpl = (review && review.packetTemplate) || 'design';
  const nowTpl = (state && state.packetTemplate) || 'design';
  if (usedTpl !== nowTpl) p.push(`评审用的模板（${usedTpl}）与 run.json 当前模板（${nowTpl}）不一致——判据被事后改过`);
  return p;
}

/** 外来文件的可见化：不阻断，但必须逐条进 warnings（否则门禁路径上「别的刀」是黑箱） */
function foreignWarnings(foreign) {
  return (foreign || []).map((f) => `[foreign] ${f.file}（已声明属于别的刀，未阻断）`);
}

/** 四个拦截点。任一失败即抛 GateError，且都带可复制的复现命令。 */
function assertHook(hook, state, ctx = {}) {
  const cwd = ctx.cwd || process.cwd();

  if (hook === 'pre-dispatch') {
    const r = flowCheck({ maxLanes: state.maxLanes, lanes: state.lanes });
    if (!r.ok) {
      throw new GateError('PRE_DISPATCH', `车道校验未过：${r.problems.map((p) => p.code).join(', ')}`,
        'node scripts/harness/flow_check.cjs <flow.json>');
    }
    // 起点复核：baseSha 必须等于远端 main 的真实 sha。
    // 远端不可达时**降级为警告**——离线作业不该被网络拦住，但要留下「起点未经核实」的痕迹。
    if (ctx.remoteCheck === 'off') {
      return { warnings: ['--remote-check=off：跳过远端复核，baseSha 仅来自本地 origin/main 引用'] };
    }
    const remote = ctx.remoteMain ? ctx.remoteMain(cwd) : remoteMainSha(cwd);
    if (!remote || remote.error) {
      return { warnings: [`远端复核跳过（${String((remote && remote.error) || '无返回').slice(0, 80)}）：baseSha 仅来自本地 origin/main 引用`] };
    }
    if (String(remote.sha).toLowerCase() !== String(state.baseSha).toLowerCase()) {
      const msg = `run 的 baseSha（${String(state.baseSha).slice(0, 8)}）与远端 main（${String(remote.sha).slice(0, 8)}）不一致：远端已前进，或本地引用被拨回`;
      // **默认只警告，不阻断**：baseSha 是**开刀那一刻的快照**，长命 PR / 多刀并行时天然落后于远端；
      // 把「落后」当错误会误杀正常流程（CI 里 `origin/main` 的语义也与本地不同——本仓 CI 实测红过）。
      // 只有显式 `--remote-check=on` 才当阻断，用于「我这刀必须从最新主干开」的强约束场景。
      if (ctx.remoteCheck === 'on') {
        throw new GateError('BASE_STALE', msg, 'node scripts/harness/state.cjs resume <run.json>');
      }
      return { warnings: [`${msg}（建议先 resume；要强制阻断用 --remote-check=on）`] };
    }
    return;
  }

  if (hook === 'pre-review') {
    if (!ctx.packetPath) throw new GateError('PRE_REVIEW', '缺 packetPath：评审前必须先有评审包', 'node scripts/harness/state.cjs advance <run.json> review --packet <评审包>');
    // 模板来自 run.json（影响判定结果的输入必须可复算）
    const template = state.packetTemplate || 'design';
    if (!PACKET_TEMPLATES.includes(template)) {
      throw new GateError('BAD_PACKET_TEMPLATE', `run.json 的 packetTemplate 非法：${JSON.stringify(template)}（合法：${PACKET_TEMPLATES.join('|')}）`,
        'node scripts/harness/packet_check.cjs <包> --template=design|code');
    }
    const r = packetCheck(ctx.packetPath, { template });
    if (!r.ok) {
      throw new GateError('PRE_REVIEW', `评审包不合规（模板 ${template}）：${r.violations.map((v) => `L${v.line}:${v.rule}`).join(', ')}`,
        `node scripts/harness/packet_check.cjs ${ctx.packetPath} --template=${template}`);
    }
    if (!ctx.fingerprintBefore) {
      throw new GateError('PRE_REVIEW', '缺 fingerprintBefore：无法在评审后比对',
        'node scripts/harness/fingerprint.cjs > /tmp/fp.json');
    }
    // ：fanin 的退出条件之一是车道归属干净
    const lg = laneGuard(state, cwd, { runner: ctx.laneGuardRunner, skipWorktreeCheck: ctx.skipWorktreeCheck });
    if (!lg.ok) {
      throw new GateError('PRE_REVIEW',
        `车道归属未过：${lg.violations.length} 条违规${lg.errors.length ? ` + ${lg.errors.length} 条错误（${lg.errors.join('; ')}）` : ''}`,
        'node scripts/harness/lane_guard.cjs <run.json>');
    }
    // 外来文件必须逐条可见（不阻断 ≠ 不汇报）：评审实测「只在 CLI 打印」= 门禁路径上是黑箱
    return { warnings: foreignWarnings(lg.foreign) };
  }

  if (hook === 'pre-merge') {
    const review = state.review;
    if (!review || review.verdict !== 'pass') {
      throw new GateError('PRE_MERGE', `评审结论不是 pass（当前 ${review ? review.verdict : '无评审'}）`,
        'node scripts/harness/state.cjs show <run.json>');
    }
    // 复算写入侧约束：手写 / 被改过的 run.json 不会经过 recordReview
    const shape = reviewShapeProblems(review, state);
    if (shape.length) {
      throw new GateError('PRE_MERGE', `评审结论不合规：${shape.join('; ')}`,
        'node scripts/harness/state.cjs show <run.json>');
    }

    // 车道结果必须齐全且全 done（评审 R3：failed/skipped 车道也曾能 merge）
    const lanes = state.lanes || [];
    const byLane = new Map((state.laneResults || []).map((r) => [r.laneId, r]));
    const missing = lanes.filter((l) => !byLane.has(l.id)).map((l) => l.id);
    if (missing.length) {
      throw new GateError('PRE_MERGE', `缺 ${missing.length} 条车道结果：${missing.join(', ')}`,
        'node scripts/harness/state.cjs lane <run.json> <result.json>');
    }
    const notDone = lanes.filter((l) => byLane.get(l.id).status !== 'done').map((l) => `${l.id}:${byLane.get(l.id).status}`);
    if (notDone.length) {
      throw new GateError('PRE_MERGE', `有车道没跑成：${notDone.join(', ')}`, 'node scripts/harness/state.cjs show <run.json>');
    }

    if (!ctx.fingerprintBefore) {
      throw new GateError('PRE_MERGE', '缺 fingerprintBefore', 'node scripts/harness/fingerprint.cjs > /tmp/fp.json');
    }
    const g = reviewGuard(ctx.fingerprintBefore, cwd);
    if (!g.ok) throw new GateError('PRE_MERGE', `评审期间工作区变了：${g.changed.join(', ') || '(内容变更)'}`, 'git status --porcelain');

    const lg = laneGuard(state, cwd, { runner: ctx.laneGuardRunner, skipWorktreeCheck: ctx.skipWorktreeCheck });
    if (!lg.ok) {
      throw new GateError('PRE_MERGE',
        `车道归属未过：${lg.violations.length} 条违规${lg.errors.length ? ` + ${lg.errors.length} 条错误（${lg.errors.join('; ')}）` : ''}`,
        'node scripts/harness/lane_guard.cjs <run.json>');
    }
    const warnings = foreignWarnings(lg.foreign);

    // ：pr 的退出条件 —— 正文含 `Closes #{issue}`（给了正文才校验；CI 的 git-gate 兜底）
    if (ctx.prBody !== undefined) {
      const re = new RegExp(`Closes\\s+#${state.issue}\\b`, 'i');
      if (!re.test(String(ctx.prBody))) {
        throw new GateError('PRE_MERGE', `PR 正文没有 \`Closes #${state.issue}\``, `gh pr view <pr> --json body`);
      }
    }

    // CI 判据。fail-closed：没数据不许假定绿。
    let runs = ctx.ciRuns;
    let pr = ctx.pr;
    const hasRuns = Array.isArray(runs) ? runs.length > 0 : !!runs;
    if (!hasRuns && pr) {
      const f = fetchCiRuns(pr, { cwd, exec: ctx.ghExec });
      if (f.error) throw new GateError('PRE_MERGE', `取 CI 失败：${f.error}`, `node scripts/harness/ci_check.cjs ${pr}`);
      runs = f.runs;
      pr = String(pr);
    }
    if (!hasRuns && !pr) {
      throw new GateError('PRE_MERGE', '缺 CI 数据：必须给 ctx.ciRuns 或 ctx.pr（"没看到红的"不等于"是绿的"）',
        'node scripts/harness/ci_check.cjs <pr>');
    }
    const ci = evaluateCiRuns(runs);
    if (!ci.ok) {
      throw new GateError('PRE_MERGE',
        `CI 判据未过：${ci.problems.map((p) => `${p.code}(${p.detail})`).join('; ')}`,
        `node scripts/harness/ci_check.cjs ${pr || '<pr>'}`);
    }
    return { warnings };
  }

  if (hook === 'post-merge') {
    const runs = ctx.mainRuns || [];
    if (!runs.length) {
      throw new GateError('POST_MERGE', '没有 main push run 数据：不能假定它绿了',
        'gh api "repos/<owner>/<repo>/actions/runs?head_sha=<sha>"');
    }
    const bad = runs.filter((r) => String(r.conclusion || '').toLowerCase() !== 'success');
    if (bad.length) {
      throw new GateError('POST_MERGE', `main 上有失败的 run：${bad.map((b) => `${b.name}:${b.conclusion}`).join(', ')}`,
        'gh run view --log-failed');
    }
    return;
  }

  throw new GateError('BAD_HOOK', `未知钩子：${hook}`);
}

/* ---------------------------------------------------------------- CLI */

function usage() {
  console.error('用法：');
  console.error('  node scripts/harness/state.cjs init <flow.json> [outPath]');
  console.error('  node scripts/harness/state.cjs show <run.json>');
  console.error('  node scripts/harness/state.cjs advance <run.json> <nextStage> [flags]');
  console.error('      --packet <评审包> --packet-template=design|code  # 模板须在进 review 前设定');
  console.error('      --fingerprint <指纹.json> --ci-json <checks.json>');
  console.error('      --pr <PR号> --main-runs <runs.json> --pr-body <PR正文文件> --journey <journey.md>');
  console.error('      --remote-check=on|off  # 默认只警告；on=baseSha 与远端不一致即阻断');
  console.error('  node scripts/harness/state.cjs hooks <hook> <run.json> [flags]');
  console.error('  node scripts/harness/state.cjs dispatch <run.json>');
  console.error('  node scripts/harness/state.cjs lane <run.json> <lane-result.json>');
  console.error('  node scripts/harness/state.cjs review <run.json> <review.json> [--packet P]');
  console.error('  node scripts/harness/state.cjs resume <run.json>');
}

/** `--packet x --ci-json y --template=code` → { packet:'x', ciJson:'y', template:'code', rest:[…] } */
function parseFlags(argv) {
  const out = { rest: [] };
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const raw = a.slice(2);
      const eq = raw.indexOf('=');
      if (eq !== -1) {
        // `--key=value`：值自带，不吞下一个参数（旧写法只支持空格分隔，没法传布尔开关）
        out[camel(raw.slice(0, eq))] = raw.slice(eq + 1);
      } else {
        out[camel(raw)] = argv[i + 1];
        i += 1;
      }
    } else {
      out.rest.push(a);
    }
  }
  return out;
}

const readJson = (p) => JSON.parse(readFileSync(resolve(p), 'utf8'));

function ctxFromFlags(flags, extra = {}) {
  const ctx = { cwd: process.cwd(), ...extra };
  if (flags.packet) ctx.packetPath = resolve(flags.packet);
  if (flags.packetTemplate) ctx.packetTemplate = flags.packetTemplate;
  if (flags.remoteCheck) ctx.remoteCheck = flags.remoteCheck;
  if (flags.fingerprint) ctx.fingerprintBefore = readJson(flags.fingerprint);
  if (flags.ciJson) ctx.ciRuns = readJson(flags.ciJson);
  if (flags.mainRuns) ctx.mainRuns = readJson(flags.mainRuns);
  if (flags.pr) ctx.pr = flags.pr;
  if (flags.prBody) ctx.prBody = readFileSync(resolve(flags.prBody), 'utf8');
  if (flags.journey) ctx.journeyPath = resolve(flags.journey);
  return ctx;
}

function main(argv) {
  const flags = parseFlags(argv);
  const [sub, a, b] = flags.rest;
  if (!sub || sub === '-h' || sub === '--help') {
    usage();
    return 2;
  }
  try {
    if (sub === 'init') {
      if (!a) { usage(); return 2; }
      const flow = readJson(a);
      const cwd = process.cwd();
      const state = createRun(flow, cwd);
      const out = b ? resolve(b) : defaultRunPath(flow.slug, cwd);
      const saved = writeRun(state, out);
      console.log(`✓ 已建 run.json：${out}（stage=${saved.stage} · baseSha=${saved.baseSha.slice(0, 8)}）`);
      return 0;
    }
    if (sub === 'show') {
      if (!a) { usage(); return 2; }
      const s = readRun(a);
      console.log(JSON.stringify({
        stage: s.stage, issue: s.issue, slug: s.slug, seq: s.seq,
        baseSha: (s.baseSha || '').slice(0, 8),
        lanes: (s.lanes || []).map((l) => l.id),
        laneResults: (s.laneResults || []).map((r) => `${r.laneId}:${r.status}`),
        review: s.review ? `${s.review.verdict}(round ${s.review.round})` : null,
        stale: (s.stale || []).length,
      }, null, 2));
      return 0;
    }
    if (sub === 'advance') {
      if (!a || !b) { usage(); return 2; }
      const s = readRun(a);
      const next = advanceStage(s, b, ctxFromFlags(flags, { path: resolve(a) }));
      console.log(`✓ ${s.stage} → ${next.stage}（seq=${next.seq}）`);
      return 0;
    }
    if (sub === 'hooks') {
      if (!a || !b) { usage(); return 2; }
      const s = readRun(b);
      const r = assertHook(a, s, ctxFromFlags(flags));
      for (const w of (r && r.warnings) || []) console.warn(`! ${w}`);
      console.log(`✓ 钩子 ${a} 通过`);
      return 0;
    }
    if (sub === 'dispatch') {
      if (!a) { usage(); return 2; }
      const s = readRun(a);
      const r = dispatchLanes(s, { cwd: process.cwd() });
      console.log(`✓ 车道 worktree：新建 ${r.created.length}（${r.created.join(', ') || '无'}）· 已存在 ${r.existed.length}（${r.existed.join(', ') || '无'}）`);
      return 0;
    }
    if (sub === 'lane') {
      if (!a || !b) { usage(); return 2; }
      const s = readRun(a);
      const result = readJson(b);
      const saved = recordLaneResult(s, result, { path: resolve(a), cwd: process.cwd() });
      console.log(`✓ 已记车道 ${result.laneId}（${result.status}）· laneResults=${saved.laneResults.length} · seq=${saved.seq}`);
      return 0;
    }
    if (sub === 'review') {
      if (!a || !b) { usage(); return 2; }
      const s = readRun(a);
      const review = readJson(b);
      const saved = recordReview(s, review, { path: resolve(a), packetPath: flags.packet ? resolve(flags.packet) : undefined });
      console.log(`✓ 已记评审 ${review.verdict}（round ${review.round}）· 降级累计 ${saved.counters.reviewsDowngraded} 次`);
      return 0;
    }
    if (sub === 'resume') {
      if (!a) { usage(); return 2; }
      const r = resumeRun(a, { cwd: process.cwd() });
      if (r.action === 'resume') {
        console.log(`✓ 可继续：stage=${r.state.stage}（baseSha 未变）`);
      } else {
        console.log(`! 远端已前进：baseSha 更新，回到 plan，归档 ${r.archived} 条 laneResults 到 stale[]，移除车道 worktree ${r.removed.length} 条（${r.removed.join(', ') || '无'}）`);
      }
      return 0;
    }
    usage();
    return 2;
  } catch (e) {
    if (e instanceof GateError) {
      console.error(`✗ [${e.code}] ${e.message}`);
      if (e.repro) console.error(`  复现：${e.repro}`);
      return 1;
    }
    console.error(`✗ ${e.message}`);
    return 2;
  }
}

module.exports = {
  STAGES, NEXT, STAGE_HOOK, LANE_STATUS, LANE_REASON, VERDICTS, MAX_REVIEW_ROUND, PASS_ITEM_RE,
  GateError, createRun, writeRun, readRun, advanceStage, assertHook, assertStageExit,
  defaultRunPath, resolveBaseSha, dispatchLanes, recordLaneResult, recordReview, resumeRun,
  sha256File, isWorktreeOf, worktreeBranch, isDescendantOf, reviewShapeProblems,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
