#!/usr/bin/env node
/**
 * harness/journal —— 写 journey 当天节（第 8 个 stage）
 *
 * 不做自己的格式：一律转调 `.claude/skills/journey-keeper/scripts/add_entry.py`。
 * 理由：格式只有一个真源（skill），harness 再造一套必然漂移。
 *
 * 用法（参数原样透传给 add_entry.py）：
 *   node scripts/harness/journal.cjs --title "…" --done "…" [--decision K] [--output O] [--pitfall P] [--merge-day]
 * 退出码：0 = 写入成功；1 = 脚本报错；2 = 环境缺失（python / skill 不存在）
 */
'use strict';

const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const REL_SCRIPT = '.claude/skills/journey-keeper/scripts/add_entry.py';

function findPython() {
  for (const bin of ['python', 'python3', 'py']) {
    const r = spawnSync(bin, ['-c', 'print(1)'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

/**
 * @param {string[]} args 透传给 add_entry.py 的参数
 * @param {{cwd?:string, journey?:string}} opts
 */
function journal(args, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const script = resolve(cwd, REL_SCRIPT);
  if (!existsSync(script)) return { code: 2, stdout: '', stderr: `找不到 ${REL_SCRIPT}` };
  const python = findPython();
  if (!python) return { code: 2, stdout: '', stderr: '找不到 python（python/python3/py 都不可用）' };
  const journey = opts.journey || 'journey.md';
  const r = spawnSync(python, [script, journey, ...args], { cwd, encoding: 'utf8' });
  const code = r.status === null ? 2 : r.status;
  const out = { code, stdout: r.stdout || '', stderr: r.stderr || '' };
  if (code !== 0) return out;

  // 写后自校验：当天节必须真的在文件里。
  // 只信 add_entry 的退出码不够——它可能写进了别的日期节（--date），而"今天没记"是常见漏步骤。
  const abs = resolve(cwd, journey);
  if (!existsSync(abs)) return { ...out, code: 1, stderr: `${journey} 不存在（写入报告成功但文件不在）` };
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (!new RegExp(`^### ${day} · `, 'm').test(readFileSync(abs, 'utf8'))) {
    return { ...out, code: 1, stderr: `${journey} 里没有 ${day} 的节（第 7 步要求当天节）` };
  }
  return out;
}

function usage() {
  console.error('用法：node scripts/harness/journal.cjs --title "…" --done "…" [--decision K] [--output O] [--pitfall P] [--merge-day]');
}

function main(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    usage();
    return 2;
  }
  const r = journal(argv);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  return r.code;
}

module.exports = { journal, findPython, REL_SCRIPT };

if (require.main === module) process.exit(main(process.argv.slice(2)));
