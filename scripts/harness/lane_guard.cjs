#!/usr/bin/env node
/**
 * harness/lane_guard —— 车道越界与孤儿检查（闸门 2）
 *
 * 为什么不用"事后归属"：flowCheck 已强制各车道 glob 两两不相交，
 * 于是"同一文件被两条车道认领"这个分支永远不成立——判据不可实现。
 * 所以每条车道跑在**自己的子 worktree + 独立分支**里，"谁写的"由 git 记：
 *   scope  = 该车道 diff 里出现了自己 glob 之外的文件
 *   orphan = 父 worktree 里出现、不属于任何车道、也不在 pmExempt 的改动
 *
 * 可测试性：git 访问走 `runner(cwd, args) -> string[] | null`，默认实现调 git。
 * 单测注入假 runner 穷举分类逻辑；集成测试再用真 git 验一次接线。
 * （真实仓库 git ~100ms，但新建临时仓库要 6s，所以测试不建临时仓库。）
 *
 * 用法：
 *   node scripts/harness/lane_guard.cjs <run.json> [cwd]
 * 退出码：0 = 干净；1 = 有违规；2 = 用法/读文件失败
 */
'use strict';

const { execFileSync, execSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const { matchGlob, normalizeGlob, BLACKLIST_GLOBS } = require('./flow_check.cjs');

/** PM 独占路径：出现这些改动不算孤儿（黑名单本身就是"只归 PM"） */
const PM_EXEMPT = [...BLACKLIST_GLOBS];

/**
 * 目录是不是**它自己**的 worktree。
 * 为什么需要：仓库内任意普通目录上跑 `git diff` 都不报错，量到的是父工作区的改动，
 * 于是"从未跑过的车道"能照抄父仓 diff 通过检查（评审实测）。
 */
function isRealWorktree(cwd, rel) {
  if (!existsSync(resolve(cwd, rel))) return false;
  try {
    const top = execFileSync('git', ['-C', rel, 'rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const norm = (x) => String(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return norm(resolve(cwd, top)) === norm(resolve(cwd, rel));
  } catch {
    return false;
  }
}

/** 默认 runner：跑一条 git 命令，返回行数组；失败返回 null（不抛） */
function defaultRunner(cwd, args) {
  try {
    return execSync(`git ${args}`, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
      .split('\u0000')
      // 不 trim：`-z` 给的是精确文件名，trim 会把「 开头有空格」的名字改成另一个文件
      .filter(Boolean);
  } catch {
    return null;
  }
}

/** 一条车道实际改了哪些文件（相对车道 worktree 根） */
function laneChangedFiles(lane, baseSha, runner = defaultRunner) {
  const wt = lane.worktree;
  const committed = runner(wt, `diff --name-only -z ${baseSha}..HEAD`);
  if (committed === null) return { error: `车道 ${lane.id} 的 worktree 不可用：${wt}`, files: [] };
  const dirty = runner(wt, 'diff --name-only -z HEAD') || [];
  const untracked = runner(wt, 'ls-files --others --exclude-standard -z') || [];
  return { error: null, files: [...new Set([...committed, ...dirty, ...untracked])].sort() };
}

/**
 * 纯分类：给定"每条车道的改动文件 + 父工作区改动文件"，算出违规。不碰 git，便于穷举边界。
 *
 * 三类归属（多会话并行下，不能假设一个工作区只有一条车道）：
 *   - 本 run 车道认领 → 不算
 *   - `pmExempt`（PM 独占路径）→ 不算
 *   - `foreignGlobs`（**别的刀**已声明的路径）→ `foreign`，**不阻断但逐条可见**
 *   - 其余 → `orphan`，**照样阻断**（兜底不能丢：无主改动不许悄悄过）
 *
 * 为什么 foreign 不阻断而不是"全放行"：拦截的目的是「别把不相干的改动混进本刀」，
 * 而 stash 隔离那套会让操作者承担丢文件的风险。声明 + 可见 + 仍然拦真正的无主文件，才是对的粒度。
 */
function classify({ laneFiles, parentFiles, pmExempt = PM_EXEMPT, foreignGlobs = [], lanes }) {
  const violations = [];
  const foreign = [];
  const claimed = new Set();
  for (const lane of lanes) {
    const files = laneFiles[lane.id] || [];
    for (const f of files) claimed.add(f);
    for (const f of files) {
      const allowed = matchGlob(f, lane.globs || []);
      const blacklisted = matchGlob(f, BLACKLIST_GLOBS);
      if (!allowed || blacklisted) {
        violations.push({ kind: 'scope', file: f, lane: lane.id, ...(blacklisted ? { blacklisted: true } : {}) });
      }
    }
  }
  for (const f of parentFiles) {
    if (claimed.has(f)) continue;
    if (matchGlob(f, pmExempt)) continue;
    if (matchGlob(f, foreignGlobs)) {
      foreign.push({ kind: 'foreign', file: f });
      continue;
    }
    violations.push({ kind: 'orphan', file: f, lane: '' });
  }
  return { violations, foreign };
}

/**
 * `foreignGlobs` 的护栏：一条 `**` 就能让父工作区**全放行**（评审实测 D3 可被滥用）。
 * 判据：每条必须含 `/`（至少两段），且不得以通配符开头。
 * 合格：`specs/003-ui/**`、`tmp/harness-s2/**`；一律拒：`**`、`*`、`**\/*`、`/`。
 */
function validateForeignGlobs(list) {
  const bad = [];
  for (const g of Array.isArray(list) ? list : []) {
    // **先按 matchGlob 的口径归一**：它会削掉 `./`、折反斜杠、补尾 `**`。
    // 不归一就判，`./**` 会被当成「首段是 . 的合法目录」，而 matchGlob 眼里它就是 `**`
    // ——护栏形同虚设（第 2 轮评审实测端到端全放行）。
    const s = normalizeGlob(String(g).trim());
    const segments = s.split('/');
    const first = segments[0];
    // 首段必须是**字面目录名**（无通配符、不是 . / ..），且至少两段
    const literal = /^[a-z0-9_-]+$/i.test(first);
    if (!literal || segments.length < 2) bad.push(g);
  }
  return bad;
}

/**
 * @param {{baseSha:string, lanes:{id:string,worktree:string,globs:string[]}[], foreignGlobs?:string[]}} state
 * @param {string} cwd 父 worktree（扇入后的那棵）
 * @param {{runner?:Function, skipWorktreeCheck?:boolean, foreignGlobs?:string[]}} [opts]
 */
function laneGuard(state, cwd, opts = {}) {
  const runner = opts.runner || defaultRunner;
  // 显式开关：测试要跳过真实路径校验必须明写 skipWorktreeCheck（不能靠"有没有注入 runner"推断——
  // pre-merge 会透传 laneGuardRunner，那会让这层校验在公开 API 上被静默关掉，评审 R3 实测）
  const strictWorktree = opts.skipWorktreeCheck !== true;
  const errors = [];
  const laneFiles = {};

  // 畸形输入必须报错，不能"没数据所以通过"（评审 R1：{"lanes":[]} 曾判干净）
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, violations: [], orphan: [], errors: ['run.json 不是对象'], laneFiles: {} };
  }
  if (typeof state.baseSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(state.baseSha)) {
    return { ok: false, violations: [], orphan: [], errors: [`baseSha 缺失或非法：${JSON.stringify(state.baseSha)}`], laneFiles: {} };
  }
  if (!Array.isArray(state.lanes) || state.lanes.length === 0) {
    return { ok: false, violations: [], orphan: [], errors: ['lanes 为空：没有车道就无法判定归属'], laneFiles: {} };
  }

  for (const lane of state.lanes || []) {
    if (!lane.worktree) {
      errors.push(`车道 ${lane.id} 没有 worktree 字段`);
      continue;
    }
    if (strictWorktree && !isRealWorktree(cwd, lane.worktree)) {
      errors.push(`车道 ${lane.id} 的目录不是有效 worktree（或不存在）：${lane.worktree}`);
      continue;
    }
    const { error, files } = laneChangedFiles(lane, state.baseSha, runner);
    if (error) {
      errors.push(error);
      continue;
    }
    laneFiles[lane.id] = files;
  }

  const parentDiff = runner(cwd, `diff --name-only -z ${state.baseSha}..HEAD`) || [];
  const parentDirty = runner(cwd, 'diff --name-only -z HEAD') || [];
  const parentUntracked = runner(cwd, 'ls-files --others --exclude-standard -z') || [];
  const parentFiles = [...new Set([...parentDiff, ...parentDirty, ...parentUntracked])];

  // foreign 的两种来源：run.json 里声明的（本刀配置）+ 调用方临时传入的（CLI --foreign）
  const declared = Array.isArray(state.foreignGlobs) ? state.foreignGlobs : [];
  const passed = Array.isArray(opts.foreignGlobs) ? opts.foreignGlobs : [];
  const foreignGlobs = [...new Set([...declared, ...passed])];

  const tooBroad = validateForeignGlobs(foreignGlobs);
  if (tooBroad.length) {
    errors.push(`foreignGlobs 过宽（每条必须含 / 且不以通配符开头）：${tooBroad.join(', ')}——一条 ** 就能放行整个工作区`);
  }

  const { violations, foreign } = classify({ laneFiles, parentFiles, foreignGlobs, lanes: state.lanes || [] });

  return {
    ok: violations.length === 0 && errors.length === 0,
    violations,
    foreign,
    orphan: violations.filter((v) => v.kind === 'orphan').map((v) => v.file),
    errors,
    laneFiles,
  };
}

function usage() {
  console.error('用法：node scripts/harness/lane_guard.cjs <run.json> [cwd] [--foreign=glob1,glob2]');
  console.error('  run.json 需含 baseSha 与 lanes[{id,worktree,globs}]；可选 foreignGlobs');
  console.error('  --foreign 用于临时声明"这些路径属于别的刀"，不阻断但仍逐条列出');
}

function main(argv) {
  const foreignArg = argv.find((a) => a.startsWith('--foreign='));
  const foreignGlobs = foreignArg
    ? foreignArg.slice('--foreign='.length).split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const args = argv.filter((a) => !a.startsWith('--foreign='));
  const file = args[0];
  if (!file || file === '-h' || file === '--help') {
    usage();
    return 2;
  }
  let state;
  try {
    state = JSON.parse(readFileSync(resolve(file), 'utf8'));
  } catch (e) {
    console.error(`读不了 run.json：${e.message}`);
    return 2;
  }
  const cwd = args[1] || process.cwd();
  const r = laneGuard(state, cwd, { foreignGlobs });
  if (r.ok) {
    const n = Object.keys(r.laneFiles).length;
    const total = Object.values(r.laneFiles).reduce((a, b) => a + b.length, 0);
    console.log(`✓ 车道归属干净（${n} 条车道 / ${total} 个改动文件，越界 0 · 孤儿 0 · 外来 ${r.foreign.length}）`);
    // 外来文件必须逐条可见：不阻断 ≠ 不汇报（否则"别的刀"就成了黑箱）
    for (const f of r.foreign) console.log(`  · [foreign] ${f.file}（已声明属于别的刀，不阻断）`);
    return 0;
  }
  console.error(`✗ 车道归属有问题：${r.violations.length} 条违规${r.errors.length ? ` + ${r.errors.length} 条环境错误` : ''}`);
  for (const v of r.violations) console.error(`  [${v.kind}] ${v.file}${v.lane ? ` ← ${v.lane}` : '（不属于任何车道）'}`);
  for (const f of r.foreign) console.error(`  · [foreign] ${f.file}（已声明属于别的刀）`);
  for (const e of r.errors) console.error(`  [env] ${e}`);
  return 1;
}

module.exports = { laneGuard, laneChangedFiles, classify, defaultRunner, isRealWorktree, PM_EXEMPT, validateForeignGlobs };

if (require.main === module) process.exit(main(process.argv.slice(2)));
