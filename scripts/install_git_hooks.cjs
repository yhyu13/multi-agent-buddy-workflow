#!/usr/bin/env node
/**
 * 安装 Git 本地闸门（pre-commit / pre-push）
 *
 * hook 源文件放在 scripts/git-hooks/（可入库、可 review），
 * 安装脚本把它们复制到 .git/hooks/。
 *
 * 用法：
 *   node scripts/install_git_hooks.cjs          # 安装
 *   node scripts/install_git_hooks.cjs --check  # 只检查
 *   node scripts/install_git_hooks.cjs --remove # 卸载
 */
'use strict';

const { existsSync, copyFileSync, chmodSync, unlinkSync, readFileSync, mkdirSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { execSync } = require('node:child_process');

const ROOT = resolve(__dirname, '..');
const SRC = resolve(ROOT, 'scripts/git-hooks');
const mode = process.argv.includes('--check') ? 'check'
  : process.argv.includes('--remove') ? 'remove'
  : 'install';
const HOOKS = ['pre-commit', 'pre-push'];
const MARKER = 'Buddy Workflow · Git';

function gitDir() {
  try {
    const out = execSync('git rev-parse --git-common-dir', { cwd: ROOT, encoding: 'utf8' }).trim();
    return resolve(ROOT, out);
  } catch { return resolve(ROOT, '.git'); }
}

const HOOKS_DIR = join(gitDir(), 'hooks');

console.log('Buddy Workflow · Git 本地闸门安装');
console.log('='.repeat(52));
console.log('hooks 目录：' + HOOKS_DIR + '\n');

if (!existsSync(SRC)) {
  console.error('✗ 找不到源目录 ' + SRC);
  process.exit(1);
}

if (mode === 'check') {
  let allOk = true;
  for (const h of HOOKS) {
    const target = join(HOOKS_DIR, h);
    const src = join(SRC, h);
    if (!existsSync(target)) {
      console.log('  ✗ ' + h + ' 未安装');
      allOk = false;
      continue;
    }
    const same = readFileSync(target, 'utf8') === readFileSync(src, 'utf8');
    console.log('  ' + (same ? '✓' : '!') + ' ' + h + ' ' + (same ? '已安装且是最新' : '已安装但版本不同（重装即可）'));
    if (!same) allOk = false;
  }
  console.log('\n' + (allOk ? '本地闸门就绪。' : '需要运行：node scripts/install_git_hooks.cjs'));
  process.exit(allOk ? 0 : 1);
}

if (mode === 'remove') {
  for (const h of HOOKS) {
    const target = join(HOOKS_DIR, h);
    if (!existsSync(target)) continue;
    const content = readFileSync(target, 'utf8');
    if (content.includes(MARKER) || content.includes('git_gate_check.cjs')) {
      unlinkSync(target);
      console.log('  ✓ ' + h + ' 已卸载');
    } else {
      console.log('  ! ' + h + ' 不是本模板的 hook，未动');
    }
  }
  process.exit(0);
}

mkdirSync(HOOKS_DIR, { recursive: true });
let installed = 0;
for (const h of HOOKS) {
  const src = join(SRC, h);
  const target = join(HOOKS_DIR, h);
  if (!existsSync(src)) { console.log('  ✗ 源文件缺失：' + src); continue; }
  try {
    copyFileSync(src, target);
    try { chmodSync(target, 0o755); } catch { /* Windows ignore */ }
    console.log('  ✓ ' + h + ' 已安装');
    installed += 1;
  } catch (e) {
    console.log('  ✗ ' + h + ' 安装失败：' + e.message);
  }
}
console.log('\n已安装 ' + installed + '/' + HOOKS.length + ' 个 hook。');
console.log('绕法（确实需要时）：git commit --no-verify / git push --no-verify');
process.exit(installed === HOOKS.length ? 0 : 1);
