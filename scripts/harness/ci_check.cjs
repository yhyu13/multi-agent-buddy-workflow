#!/usr/bin/env node
/**
 * harness/ci_check —— merge 前的 CI 判据
 *
 * 口径**逐字对齐** `docs/delivery-flow.md`「CI 绿的判据」：
 *   ① 没有一条还在跑（status 必须是 completed）
 *   ② 没有一条不是 SUCCESS（`FAILURE`/`CANCELLED`/`TIMED_OUT`/`ACTION_REQUIRED`/`SKIPPED`/`NEUTRAL`
 *      一律不算绿——**第一版把 skipped/neutral 放行了，与文档冲突，评审抓出**）
 *   ③ 预期的那几条确实出现过（`EXPECTED_CHECKS`；"没看到某条" ≠ "它通过了"）
 *   另外：**名单里出现不认识的检查，同样算进判据**（② 对全部 run 生效，不只挑名单看）
 *
 * fail-closed：空数组 = NO_RUNS = 不通过。**"没看到红的"不等于"是绿的"**。
 *
 * 两条防伪：
 *   - **不采信调用方给的 bucket**：bucket 一律由 state/conclusion 自己算
 *     （评审实测：`{conclusion:'failure', bucket:'pass'}` 曾判绿 —— `--json` 快照路径可手写）
 *   - 名字匹配允许矩阵后缀（`test (ubuntu-latest)` 命中 `test`），但不做模糊包含
 *
 * 用法：
 *   node scripts/harness/ci_check.cjs <pr>                    # 走 gh pr checks 取
 *   node scripts/harness/ci_check.cjs --json <checks.json>    # 吃本地快照（离线/CI 用）
 * 退出码：0 = 三判据全过；1 = 判定不通过；2 = 用法/取数失败
 */
'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

/**
 * 预期检查名单：优先 BUDDY_EXPECTED_CHECKS 环境变量（逗号分隔），
 * 其次仓库根 .workflow.json 的 expectedChecks，最后回退 ['gate', 'test']。
 * 改名单必须同步 docs/delivery-flow.md。
 */
function loadExpectedChecks() {
  const fromEnv = (process.env.BUDDY_EXPECTED_CHECKS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) return fromEnv;
  try {
    const configPath = resolve(__dirname, '..', '..', '.workflow.json');
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    if (Array.isArray(cfg.expectedChecks) && cfg.expectedChecks.length && cfg.expectedChecks.every((x) => typeof x === 'string' && x.trim())) {
      return cfg.expectedChecks.map((s) => s.trim());
    }
  } catch { /* fall through */ }
  return ['gate', 'test'];
}
const EXPECTED_CHECKS = loadExpectedChecks();

/** 只有 success 算绿（delivery-flow.md：SKIPPED / NEUTRAL 一律不算绿） */
const OK_CONCLUSIONS = new Set(['success']);

/** 这些状态算"还在跑"（大小写都归一成小写再判） */
const PENDING_STATUS = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested', 'in queue', 'pending_run']);

/**
 * 统一两种输入形状：
 *   - `gh pr checks <pr> --json name,state,bucket` → { name, state:'SUCCESS'|'PENDING'… , bucket }
 *   - GitHub check-runs API / statusCheckRollup   → { name, status:'COMPLETED', conclusion:'SUCCESS' }
 * 输出统一为 { name, status, conclusion, bucket }，且 **bucket 自己算**。
 */
function normalizeRun(run) {
  const name = typeof run.name === 'string' ? run.name : '';
  const rawState = (typeof run.state === 'string' ? run.state : '').trim().toLowerCase();
  const rawStatus = (typeof run.status === 'string' ? run.status : '').trim().toLowerCase();
  const rawConclusion = (typeof run.conclusion === 'string' ? run.conclusion : '').trim().toLowerCase();

  // status：优先 run.status；否则由 state 推（PENDING 与 QUEUED 都算没结论）
  let status;
  if (rawStatus) status = rawStatus;
  else if (PENDING_STATUS.has(rawState)) status = rawState;
  else if (rawState === 'pending') status = 'in_progress';
  else status = 'completed';

  const conclusion = rawConclusion || rawState;

  // bucket 由自己算，**不读 run.bucket**
  let bucket;
  if (PENDING_STATUS.has(status) || conclusion === 'pending' || conclusion === '') bucket = 'pending';
  else if (OK_CONCLUSIONS.has(conclusion)) bucket = 'pass';
  else bucket = 'fail';

  return { name, status, conclusion, bucket };
}

/** `test (ubuntu-latest)` / `test / unit` 命中 `test`；`testify` 不命中 */
function nameMatches(runName, expected) {
  if (runName === expected) return true;
  return runName.startsWith(`${expected} `) || runName.startsWith(`${expected}/`) || runName.startsWith(`${expected}(`);
}

/**
 * 三判据。**纯函数**，不碰网络，便于穷举边界。
 * @param {{name:string,status?:string,conclusion?:string,state?:string,bucket?:string}[]} rawRuns
 * @returns {{ok:boolean, runs:object[], problems:{code:string,detail:string}[], expected:string[]}}
 */
function evaluateCiRuns(rawRuns) {
  const runs = (Array.isArray(rawRuns) ? rawRuns : []).map(normalizeRun);

  // fail-closed：没有数据不能算绿
  if (!runs.length) {
    return {
      ok: false,
      runs,
      problems: [{ code: 'NO_RUNS', detail: '没有任何 check run（"没看到红的"不等于"是绿的"）' }],
      expected: [...EXPECTED_CHECKS],
    };
  }

  const problems = [];

  // ① 没有在跑的
  const pending = runs.filter((r) => r.bucket === 'pending' || PENDING_STATUS.has(r.status));
  if (pending.length) {
    problems.push({
      code: 'RUN_IN_PROGRESS',
      detail: pending.map((r) => `${r.name || '(未命名)'}:${r.status || r.conclusion}`).join(', '),
    });
  }

  // ② 没有非 SUCCESS（对**全部** run 生效，不只名单；skipped/neutral 也在这里被拦）
  const notGreen = runs.filter((r) => r.bucket === 'fail');
  if (notGreen.length) {
    problems.push({
      code: 'NOT_SUCCESS',
      detail: notGreen.map((r) => `${r.name || '(未命名)'}:${r.conclusion || r.status}`).join(', '),
    });
  }

  // ③ 预期检查都出现过（矩阵名可带后缀）
  const missing = EXPECTED_CHECKS.filter((name) => !runs.some((r) => nameMatches(r.name, name)));
  if (missing.length) {
    problems.push({ code: 'MISSING_CHECK', detail: missing.join(', ') });
  }

  return { ok: problems.length === 0, runs, problems, expected: [...EXPECTED_CHECKS] };
}

function defaultExec(args, opts = {}) {
  try {
    const stdout = execFileSync('gh', args, {
      cwd: opts.cwd || process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeoutMs || 60_000,
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: typeof e.status === 'number' ? e.status : 1, stdout: e.stdout || '', stderr: (e.stderr || e.message || '').toString() };
  }
}

/**
 * 取一个 PR 的 check 列表。**取不到就报错，不返回空数组**（"取数失败"与"确实没有 check"是两件事）。
 * @returns {{runs:object[]|null, error:string|null}}
 */
function fetchCiRuns(pr, opts = {}) {
  if (pr === undefined || pr === null || pr === '') return { runs: null, error: '缺少 PR 号' };
  const exec = opts.exec || defaultExec;
  const r = exec(['pr', 'checks', String(pr), '--json', 'name,state,bucket'], opts);
  if (!r || r.code !== 0) {
    const msg = ((r && (r.stderr || r.stdout)) || '').trim().slice(0, 300);
    return { runs: null, error: `gh pr checks ${pr} 失败（exit=${r && r.code}）：${msg || '无输出'}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { runs: null, error: `gh 输出不是合法 JSON：${String(r.stdout).slice(0, 120)}` };
  }
  if (!Array.isArray(parsed)) return { runs: null, error: 'gh 输出不是数组' };
  return { runs: parsed, error: null };
}

function formatReport(result) {
  const lines = [];
  lines.push(result.ok ? '✓ CI 判据全过' : '✗ CI 判据未过');
  lines.push(`  检查数 ${result.runs.length} · 预期 ${result.expected.join(' / ')}`);
  for (const r of result.runs) lines.push(`  · ${r.name}: ${r.conclusion || r.status}（${r.bucket}）`);
  for (const p of result.problems) lines.push(`  ✗ [${p.code}] ${p.detail}`);
  return lines.join('\n');
}

function usage() {
  console.error('用法：');
  console.error('  node scripts/harness/ci_check.cjs <pr>');
  console.error('  node scripts/harness/ci_check.cjs --json <checks.json>');
}

function main(argv) {
  const [a, b] = argv;
  if (!a || a === '-h' || a === '--help') { usage(); return 2; }

  if (a === '--json') {
    if (!b) { usage(); return 2; }
    let runs;
    try {
      const raw = JSON.parse(readFileSync(resolve(b), 'utf8'));
      runs = Array.isArray(raw) ? raw : raw.runs || raw.check_runs;
    } catch (e) {
      console.error(`✗ 读不了快照：${e.message}`);
      return 2;
    }
    const result = evaluateCiRuns(runs);
    console.log(formatReport(result));
    return result.ok ? 0 : 1;
  }

  const { runs, error } = fetchCiRuns(a);
  if (error) { console.error(`✗ ${error}`); return 2; }
  const result = evaluateCiRuns(runs);
  console.log(formatReport(result));
  return result.ok ? 0 : 1;
}

module.exports = {
  EXPECTED_CHECKS, OK_CONCLUSIONS, PENDING_STATUS, nameMatches, normalizeRun, evaluateCiRuns, fetchCiRuns, formatReport,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
