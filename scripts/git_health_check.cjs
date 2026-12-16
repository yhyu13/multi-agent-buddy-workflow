#!/usr/bin/env node
/**
 * Git 体检：一次跑出「提交没到主干 / worktree 有未提交改动 / 配置缺口」等常见问题
 *
 * 用法：node scripts/git_health_check.cjs [--ci]
 * 退出码：0 = 全绿；1 = 有 ERROR；2 = 只有 WARN
 */
'use strict';

const { execSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { resolve, basename } = require('node:path');

const ROOT = resolve(__dirname, '..');
const isCI = process.argv.includes('--ci');
const errors = [];
const warns = [];
const oks = [];
const ok = (m) => oks.push(m);
const warn = (m) => warns.push(m);
const err = (m) => errors.push(m);

function git(args, cwd = ROOT) {
  try {
    return execSync('git ' + args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch { return null; }
}

function loadConfig() {
  const p = resolve(ROOT, '.workflow.json');
  if (!existsSync(p)) { err('.workflow.json 不存在'); return {}; }
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch (e) { err('.workflow.json 不是合法 JSON：' + e.message); return {}; }
}

const config = loadConfig();
const mainBranch = config.mainBranch || 'main';

function checkRemotes() {
  const remotes = git('remote -v') || '';
  const names = [...new Set(remotes.split('\n').filter(Boolean).map((l) => l.split(/\s+/)[0]))];
  if (names.length === 0) err('没有任何 remote —— 无法推送');
  else if (names.length > 1) err('有 ' + names.length + ' 个 remote（' + names.join(', ') + '）—— 只保留一个，避免「合到哪条主干」不确定');
  else ok('remote 唯一：' + names[0]);
}

function checkWorktrees() {
  const raw = git('worktree list --porcelain') || '';
  const paths = [];
  for (const line of raw.split('\n')) {
    const m = line.match(/^worktree\s+(.*)$/);
    if (m) paths.push(m[1]);
  }
  if (!paths.length) { warn('拿不到 worktree 列表'); return; }
  const dirty = [];
  for (const p of paths) {
    const st = git('status --porcelain', p);
    if (st === null) continue;
    if (st.trim()) dirty.push(p);
  }
  ok('worktree 数量：' + paths.length + '（有未提交改动 ' + dirty.length + ' 个）');
  if (dirty.length) {
    warn('以下 worktree 有未提交改动（可能丢失，先确认归属）：\n       ' + dirty.map((p) => basename(p)).join('\n       '));
  }
}

function checkMainSync() {
  const mainRef = 'origin/' + mainBranch;
  if (git('rev-parse --verify ' + mainRef) === null) {
    warn('没有 ' + mainRef + ' —— 先 git fetch origin');
    return;
  }
  const hasLocalMain = git('rev-parse --verify ' + mainBranch) !== null;
  if (!hasLocalMain) {
    ok('本地没有 ' + mainBranch + ' 分支（只检查远端引用存在）');
    return;
  }
  const unpushed = git('rev-list --count ' + mainRef + '..' + mainBranch);
  const missing = git('rev-list --count ' + mainBranch + '..' + mainRef);
  if (unpushed === null || missing === null) { warn('无法比较本地 ' + mainBranch + ' 与 ' + mainRef); return; }
  if (Number(missing) > 0) err('本地 ' + mainBranch + ' 落后 ' + mainRef + ' ' + missing + ' 个提交 —— 先同步再动手');
  else ok('本地 ' + mainBranch + ' 不落后 ' + mainRef);
  if (Number(unpushed) > 0) warn('本地 ' + mainBranch + ' 有 ' + unpushed + ' 个未推送提交 —— 在别处看不见');
  else ok('本地 ' + mainBranch + ' 无未推送提交');
  const dirty = git('status --porcelain') || '';
  if (dirty.trim()) warn('当前工作区有未提交改动（' + dirty.trim().split('\n').length + ' 处）');
  else ok('当前工作区干净');
}

function checkConfig() {
  const giPath = resolve(ROOT, '.gitignore');
  const gi = existsSync(giPath) ? readFileSync(giPath, 'utf8') : '';
  if (!gi) warn('.gitignore 不存在');
  const sensitive = Array.isArray(config.sensitivePaths) ? config.sensitivePaths : [];
  if (!sensitive.length) warn('.workflow.json 没有 sensitivePaths');
  else {
    ok('.workflow.json 已配置 ' + sensitive.length + ' 条敏感路径');
    for (const p of sensitive) {
      if (p.startsWith('.worktrees') || p.startsWith('.harness')) continue;
      const top = p.split('/')[0].replace(/^\*/, '');
      if (top && !gi.includes(top) && !gi.includes(p)) warn('.gitignore 可能未覆盖敏感路径：' + p);
    }
  }
  const journey = config.journeyFile || 'journey.md';
  if (existsSync(resolve(ROOT, journey))) ok('journey 文件存在：' + journey);
  else warn('journey 文件不存在：' + journey);
}

console.log('Git 体检' + (isCI ? '（CI 模式）' : '') + '\n' + '='.repeat(52));
checkConfig();
if (!isCI) {
  checkRemotes();
  checkWorktrees();
  checkMainSync();
}

console.log('\n' + '='.repeat(52));
for (const m of oks) console.log('  ✓ ' + m);
for (const m of warns) console.log('  ! ' + m);
for (const m of errors) console.log('  ✗ ' + m);
console.log('\n' + '='.repeat(52));
console.log('PASS ' + oks.length + ' · WARN ' + warns.length + ' · ERROR ' + errors.length);
if (errors.length) { console.log('\nERROR 级问题必须先修。'); process.exit(1); }
if (warns.length) { console.log('\nWARN 项：确认是有意为之即可。'); process.exit(2); }
console.log('\n全绿。');
process.exit(0);
