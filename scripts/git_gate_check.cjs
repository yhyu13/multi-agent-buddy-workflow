#!/usr/bin/env node
/**
 * Git 硬闸门校验器 —— 把交付流程从"文档约定"变成"机器判定"
 *
 * 设计原则：只拦「能机器判定 + 后果严重 + 不会误伤」的规则；
 * 看着不规范但其实合理的，降级为 WARN。
 *
 * 用法：
 *   node scripts/git_gate_check.cjs --local     # 本地模式
 *   node scripts/git_gate_check.cjs --pr        # CI / PR 模式
 *
 * 退出码：0 = 通过；1 = 有 ERROR（阻断）
 */
'use strict';

const { execSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const { BRANCH_PATTERNS } = require('./lib/branch_rules.cjs');

const ROOT = resolve(__dirname, '..');

const DEFAULTS = {
  mainBranch: 'main',
  expectedChecks: ['gate', 'test'],
  gradeMarkers: true,
  journeyFile: 'journey.md',
  sensitivePaths: [
    '.env', '.env.*', '*.pem', '*.key',
    'secrets/**', 'credentials/**', 'private/**',
    '.worktrees/**', '.harness/runs/**', 'tmp/**',
  ],
};

function loadConfig() {
  const p = resolve(ROOT, '.workflow.json');
  if (!existsSync(p)) return { ...DEFAULTS };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch (e) {
    console.error('✗ 读不了 .workflow.json：' + e.message);
    process.exit(1);
  }
}

const config = loadConfig();
const mainBranch = config.mainBranch || 'main';

const mode = process.argv.includes('--pr') ? 'pr'
  : process.argv.includes('--local') ? 'local'
  : (process.env.GITHUB_EVENT_PATH ? 'pr' : 'local');

const errors = [];
const warns = [];
const oks = [];
const ok = (m) => oks.push(m);
const warn = (m) => warns.push(m);
const err = (m) => errors.push(m);

function git(args, opts = {}) {
  try {
    return execSync('git ' + args, {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts,
    }).trim();
  } catch { return null; }
}

const CONVENTIONAL = /^(feat|fix|docs|chore|refactor|test|perf|build|ci)(\([^)]+\))?!?: .+/;

function globToRegExp(glob) {
  let g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(c)) out += '\\' + c;
    else out += c;
  }
  return new RegExp(out + '$');
}

function isSensitive(file) {
  const f = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  const base = f.split('/').pop();
  for (const raw of config.sensitivePaths || []) {
    const p = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p) continue;
    if (p === '.env.example') continue;
    if (p.includes('/')) {
      if (globToRegExp(p).test(f)) return true;
    } else if (globToRegExp(p).test(base)) return true;
  }
  return false;
}

/* ============ 1. 分支名 ============ */
function checkBranchName(branch) {
  if (!branch || branch === mainBranch || branch === 'HEAD') { ok('当前在 ' + mainBranch + ' 或 detached HEAD（不适用分支名规则）'); return; }
  for (const p of BRANCH_PATTERNS) {
    if (p.re.test(branch)) {
      ok('分支名合规：' + branch + '（' + p.label + '）');
      return;
    }
  }
  err('分支名不合规：' + branch + ' —— 期望 feat/xxx | fix/xxx | docs/xxx | chore/xxx（小写、连字符分隔）');
}

/* ============ 2. PR 标题 ============ */
function checkPrTitle(title) {
  if (!title) { warn('拿不到 PR 标题，跳过（本地模式）'); return; }
  if (CONVENTIONAL.test(title.trim())) ok('PR 标题符合 conventional commit：' + title.slice(0, 60));
  else err('PR 标题不符合 conventional commit 格式：' + title + '\n     期望格式：feat: xxx / fix: xxx / docs: xxx / chore: xxx');
}

function checkPrGrade(title) {
  if (config.gradeMarkers === false) return;
  if (!title) { warn('拿不到 PR 标题，跳过分级标记检查（本地模式）'); return; }
  const hit = title.match(/【(绿|黄|红)】/);
  if (hit) ok('PR 标题带分级标记：' + hit[0]);
  else err('PR 标题缺分级标记 —— 必带【绿】【黄】【红】之一：' + title + '\n     绿 = 按既有授权可合；黄 = 需 owner 批准；红 = 只有 owner 能裁定');
}

/* ============ 3. PR 正文 ============ */
function checkPrBody(body) {
  if (!body) { warn('拿不到 PR 正文，跳过（本地模式）'); return; }
  const closes = body.match(/\b(Closes|Refs|Fixes)\s+#(\d+)/i);
  if (closes) ok('PR 正文已链 issue：' + closes[0]);
  else err('PR 正文没有链 issue —— 交付七步第 3 步要求正文写 `Closes #N` / `Refs #N` / `Fixes #N`。');
  if (/验证|测试|验收|evidence|test|verify/i.test(body)) ok('PR 正文含验证/验收相关说明');
  else warn('PR 正文未提验证证据 —— 完成的定义 = 验证证据存在');
}

/* ============ 4. journey 结构 ============ */
function checkJourneyEntries() {
  const p = resolve(ROOT, config.journeyFile || 'journey.md');
  if (!existsSync(p)) { warn((config.journeyFile || 'journey.md') + ' 不存在'); return; }
  const text = readFileSync(p, 'utf8');
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const headings = [];
  let inHistory = false;
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      inHistory = /^##\s+历史/.test(line);
      continue;
    }
    if (inHistory) continue;
    if (/^###\s/.test(line)) headings.push(line.replace(/^###\s+/, '').trim());
  }

  const dateRe = /^(\d{4}-\d{2}-\d{2})\s*·\s*\S/;
  const days = [];
  const unknown = [];
  const badDays = [];
  for (const h of headings) {
    const m = h.match(dateRe);
    if (!m) { unknown.push(h); continue; }
    const d = m[1];
    const dt = new Date(d + 'T00:00:00Z');
    if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== d) badDays.push(d);
    days.push(d);
  }
  const outOfOrder = [];
  for (let i = 1; i < days.length; i += 1) {
    if (days[i] < days[i - 1]) outOfOrder.push(days[i - 1] + ' → ' + days[i]);
  }

  const problems = [];
  if (badDays.length) problems.push('日期节日期不存在：' + badDays.join('; '));
  if (unknown.length) problems.push('无法识别的三级标题（' + unknown.length + ' 处）：' + unknown.slice(0, 5).map((h) => '"### ' + h + '"').join('; ') + ' —— 只允许 "### YYYY-MM-DD · 标题"');
  if (outOfOrder.length) problems.push('日期节倒序：' + outOfOrder.join(', ') + ' —— 用 add_entry.py 按日期正序插入');
  if (problems.length) err((config.journeyFile || 'journey.md') + ' 结构不合格：\n     ' + problems.join('\n     '));
  else ok('journey 结构合格（日期节 ' + days.length + ' 节）');
}

/* ============ 5. 敏感路径 ============ */
function checkSensitiveTracked() {
  const tracked = git('ls-files') || '';
  const files = tracked.split('\n').filter(Boolean);
  const bad = files.filter(isSensitive);
  if (bad.length) {
    err('敏感路径已被 Git 追踪：' + bad.join(', ') + '\n     公开仓库一旦入库即永久留存历史。处置：git rm --cached <文件> 并确认 .gitignore 覆盖。');
  } else {
    ok('敏感路径未被 Git 追踪');
  }
}

function checkSensitiveDiff(baseRef) {
  const base = baseRef || ('origin/' + mainBranch);
  const raw = git('diff --name-only ' + base + '...HEAD');
  if (raw === null) {
    if (mode === 'pr') err('拿不到与 ' + base + ' 的差异 —— CI 模式不能当通过');
    else warn('拿不到与 ' + base + ' 的差异，跳过');
    return;
  }
  const files = raw.split('\n').filter(Boolean);
  const bad = files.filter(isSensitive);
  const imgs = files.filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f));
  if (bad.length) err('本次变更引入了敏感路径文件：' + bad.join(', '));
  else if (imgs.length) warn('本次变更新增了 ' + imgs.length + ' 个图片文件 —— 确认不含个人信息 / 二维码 / 私有内容');
  else ok('本次变更未引入敏感路径文件');
}

/* ============ 6. CRLF ============ */
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|mp4|mp3|wav|woff2?|ttf|otf|pdf|db|jsonl|zip|gz)$/i;

function checkCrlfInCommit(baseRef) {
  const base = baseRef || ('origin/' + mainBranch);
  const raw = git('diff --name-only -z ' + base + '...HEAD');
  if (raw === null) {
    if (mode === 'pr') err('拿不到与 ' + base + ' 的差异，无法检查 CRLF');
    else warn('拿不到与 ' + base + ' 的差异，跳过 CRLF 检查');
    return;
  }
  const paths = raw.split('\0').filter(Boolean);
  const offenders = [];
  for (const p of paths) {
    if (BINARY_EXT.test(p)) continue;
    const content = git('show HEAD:' + p);
    if (content === null) continue;
    if (content.includes('\r\n')) offenders.push(p);
  }
  if (offenders.length) {
    err('本次变更的文件含 CRLF 行尾，与 .gitattributes 的 eol=lf 冲突：\n' + offenders.map((f) => '       ' + f).join('\n') + '\n     修法：git add --renormalize . 后再提交。');
  } else {
    ok('本次变更的文本文件无 CRLF');
  }
}

/* ============ 7. 本地状态 ============ */
function checkWorktreeClean() {
  const st = git('status --porcelain') || '';
  if (st.trim()) warn('工作区有 ' + st.trim().split('\n').length + ' 处改动 —— 提交前确认只有本车道的文件');
  else ok('工作区干净');
}

function checkBaseIsFresh() {
  const mainRef = 'origin/' + mainBranch;
  if (git('rev-parse --verify ' + mainRef) === null) { warn('没有 ' + mainRef + '，跳过基线检查'); return; }
  const missing = git('rev-list --count HEAD..' + mainRef);
  if (missing === null) { warn('拿不到与 ' + mainRef + ' 的关系，跳过'); return; }
  if (Number(missing) > 0) err('本分支落后 ' + mainRef + ' ' + missing + ' 个提交 —— 先同步基线再开发');
  else ok('本分支不落后 ' + mainRef);
}

/* ============ CI 模式 PR 元数据 ============ */
function loadPrMeta() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) return null;
  try {
    const ev = JSON.parse(readFileSync(eventPath, 'utf8'));
    const pr = ev.pull_request;
    if (!pr) return null;
    return {
      title: pr.title || '',
      body: pr.body || '',
      head: pr.head?.ref || '',
      base: pr.base?.ref || mainBranch,
      headSha: pr.head?.sha || '',
      baseSha: pr.base?.sha || '',
      action: ev.action || '',
      changes: Object.keys(ev.changes || {}),
    };
  } catch { return null; }
}

/* ============ 主流程 ============ */
console.log('Git 硬闸门（' + (mode === 'pr' ? 'CI / PR 模式' : '本地模式') + '）');
console.log('='.repeat(56));

if (mode === 'pr') {
  const pr = loadPrMeta();
  if (!pr) {
    err('拿不到 PR 元数据（GITHUB_EVENT_PATH 里没有 pull_request）—— 闸门无法判定，视为不通过。');
  } else {
    checkPrTitle(pr.title);
    checkPrGrade(pr.title);
    checkPrBody(pr.body);
    if (pr.head) checkBranchName(pr.head);
    const base = pr.baseSha || ('origin/' + (pr.base || mainBranch));
    checkSensitiveDiff(base);
    checkCrlfInCommit(base);
  }
  checkJourneyEntries();
  checkSensitiveTracked();
} else {
  const branch = git('rev-parse --abbrev-ref HEAD');
  checkBranchName(branch);
  checkJourneyEntries();
  checkSensitiveTracked();
  checkSensitiveDiff();
  checkCrlfInCommit();
  checkWorktreeClean();
  checkBaseIsFresh();
}

console.log('\n' + '='.repeat(56));
for (const m of oks) console.log('  ✓ ' + m);
for (const m of warns) console.log('  ! ' + m);
for (const m of errors) console.log('  ✗ ' + m);
console.log('\n' + '='.repeat(56));
console.log('PASS ' + oks.length + ' · WARN ' + warns.length + ' · ERROR ' + errors.length);

if (errors.length) {
  console.log('\n闸门拦截：以上 ERROR 必须修掉才能合入。');
  process.exit(1);
}
console.log('\n闸门通过。');
process.exit(0);
