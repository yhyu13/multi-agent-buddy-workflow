#!/usr/bin/env node
/**
 * harness/review_guard —— 评审前后指纹比对（闸门 4）
 *
 * 解决的问题：评审者「顺手改一行再报通过」= 先修好再自批。
 * 本宿主没有工具级白名单（`Bash` 仍可写），所以只能把守门放在**前后比对**：
 * 评审前存 fingerprint，评审后再取一次；不相等 → 评审作废。
 *
 * 比对三项（见 fingerprint.cjs）：porcelain / diff 全文 / 未跟踪文件内容。
 * 只比"文件名变了没"会漏掉"同一文件改内容"，第一版就被测试抓过一次。
 *
 * 这是**事后**强制，不是事前隔离。
 *
 * 用法：
 *   node scripts/harness/review_guard.cjs --snapshot <out.json> [cwd]
 *   node scripts/harness/review_guard.cjs <before.json> [cwd]
 * 退出码：0 = 未变（通过）；1 = 变了（评审作废）；2 = 用法错误
 */
'use strict';

const { readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');

const { fingerprint } = require('./fingerprint.cjs');

/**
 * @param {{porcelain:string, diffContent:string, untracked:string, files:string[]}} before
 * @param {string} cwd
 * @returns {{ok:boolean, changed:string[], added:string[], removed:string[], reason:string}}
 */
function reviewGuard(before, cwd) {
  const after = fingerprint(cwd);
  const added = after.files.filter((f) => !before.files.includes(f));
  const removed = before.files.filter((f) => !after.files.includes(f));
  const sameHash =
    after.porcelain === before.porcelain &&
    after.diffContent === before.diffContent &&
    after.untracked === before.untracked;
  const changed = [...new Set([...added, ...removed])];
  return {
    ok: sameHash,
    changed,
    added,
    removed,
    reason: sameHash ? 'ok' : (changed.length ? 'files_changed' : 'content_changed'),
  };
}

function usage() {
  console.error('用法：');
  console.error('  node scripts/harness/review_guard.cjs --snapshot <out.json> [cwd]   # 评审前存档指纹');
  console.error('  node scripts/harness/review_guard.cjs <before.json> [cwd]            # 评审后比对');
}

function main(argv) {
  const [a, b] = argv;
  if (!a || a === '-h' || a === '--help') {
    usage();
    return 2;
  }
  const cwd = (a === '--snapshot' ? argv[2] : b) || process.cwd();
  try {
    if (a === '--snapshot') {
      if (!b) { usage(); return 2; }
      const fp = fingerprint(cwd);
      writeFileSync(resolve(b), `${JSON.stringify(fp, null, 2)}\n`, 'utf8');
      console.log(`✓ 指纹已存档：${b}（改动文件 ${fp.files.length} 个）`);
      return 0;
    }
    const before = JSON.parse(readFileSync(resolve(a), 'utf8'));
    const r = reviewGuard(before, cwd);
    if (r.ok) {
      console.log('✓ 评审前后指纹一致（工作区未被改动）');
      return 0;
    }
    console.error(`✗ 评审期间工作区变了（${r.reason}）：评审作废，重跑`);
    for (const f of r.changed) console.error(`  ${f}`);
    return 1;
  } catch (e) {
    console.error(`✗ ${e.message}`);
    return 2;
  }
}

module.exports = { reviewGuard };

if (require.main === module) process.exit(main(process.argv.slice(2)));
