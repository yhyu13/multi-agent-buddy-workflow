#!/usr/bin/env node
/**
 * harness/fingerprint —— 工作区指纹（闸门）
 *
 * 为什么要它：评审者能否"看完顺手改一行"，只能靠**前后指纹一致**来判。
 *
 * 三项一起算（缺一条就漏一种改法）：
 *   ① `git status --porcelain -z -uall` 的 sha256
 *      **必须用 -z**：非 -z 输出会把中文/空格路径加引号并转义成八进制（"\344\270\255"），
 *      第一版正是因此对中文文件名完全失效（评审 R1 实测：中文文件改内容，指纹不变）。
 *   ② `git diff HEAD` **全文** sha256（不是 --stat：行数不变的内容改动看不出来）
 *   ③ 未跟踪文件的**二进制内容哈希**
 *      按 Buffer 读（不是 utf8：非法字节会被统一成 U+FFFD，不同二进制同哈希）；
 *      > 32MB 的文件只记 size+mtime（够用且不卡死）。
 *
 * **故意不覆盖 ignored 路径**：端到端验收发现纳入它们会让"快照文件写在 tmp/ 里"判成评审失格，
 * 本仓 tmp/ 有几百个本地产物 → 天天假阳性。代价：写进 ignored 的改动查不到，但那些路径不进 PR。
 *
 * 用法：
 *   node scripts/harness/fingerprint.cjs [cwd]
 * 退出码：0 = 成功；2 = 用法/环境错误
 */
'use strict';

const { execSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync, statSync } = require('node:fs');
const { join } = require('node:path');

const MAX_HASH_BYTES = 32 * 1024 * 1024;

function gitRaw(cwd, args) {
  try {
    return execSync(`git ${args}`, {
      cwd,
      encoding: 'buffer',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 128 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch {
    return null;
  }
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/**
 * 解析 `git status --porcelain -z`：NUL 分隔，无引号无转义。
 * 重命名/复制记录形如 `R  new\0old`，占两个 NUL 段。
 * @returns {{files:string[], untracked:string[]}}
 */
function parsePorcelainZ(buf) {
  const files = [];
  const untracked = [];
  if (!buf) return { files, untracked };
  const parts = buf.toString('utf8').split('\u0000');
  for (let i = 0; i < parts.length; i += 1) {
    const rec = parts[i];
    if (!rec) continue;
    const code = rec.slice(0, 2);
    const p = rec.slice(3).replace(/\\/g, '/');
    if (code.includes('R') || code.includes('C')) i += 1; // 跳过被重命名的旧路径
    if (code === '!!') continue;
    files.push(p);
    if (code === '??') untracked.push(p);
  }
  return { files: files.sort(), untracked: untracked.sort() };
}

/** 未跟踪文件内容哈希（二进制安全） */
function hashUntracked(cwd, relPaths) {
  const parts = [];
  for (const rel of relPaths) {
    const abs = join(cwd, rel);
    let h;
    try {
      const st = statSync(abs);
      if (!st.isFile()) h = `dir:${st.size}`;
      else if (st.size > MAX_HASH_BYTES) h = `big:${st.size}:${Math.round(st.mtimeMs)}`;
      else h = sha256(readFileSync(abs));
    } catch {
      h = 'unreadable';
    }
    parts.push(`${rel}\u0000${h}`);
  }
  return parts.join('\n');
}

/**
 * @param {string} cwd
 * @returns {{porcelain:string, diffContent:string, untracked:string, files:string[]}}
 */
function fingerprint(cwd) {
  const statusBuf = gitRaw(cwd, 'status --porcelain -z -uall');
  if (statusBuf === null) throw new Error(`不是 git 仓库或 git 不可用：${cwd}`);
  const { files, untracked } = parsePorcelainZ(statusBuf);

  const diffBuf = gitRaw(cwd, 'diff HEAD') || Buffer.alloc(0);

  return {
    porcelain: sha256(statusBuf),
    diffContent: sha256(diffBuf),
    untracked: sha256(hashUntracked(cwd, untracked)),
    files,
  };
}

/** 改动文件清单（不含 ignored） */
function changedFiles(cwd) {
  return [...new Set(fingerprint(cwd).files)];
}

function usage() {
  console.error('用法：node scripts/harness/fingerprint.cjs [cwd]');
  console.error('  输出 JSON：{"porcelain":"…","diffContent":"…","untracked":"…","files":[…]}');
}

function main(argv) {
  const cwd = argv[0] || process.cwd();
  if (argv[0] === '-h' || argv[0] === '--help') {
    usage();
    return 2;
  }
  try {
    console.log(JSON.stringify(fingerprint(cwd), null, 2));
    return 0;
  } catch (e) {
    console.error(String(e.message || e));
    return 2;
  }
}

module.exports = { fingerprint, changedFiles, parsePorcelainZ, sha256, MAX_HASH_BYTES };

if (require.main === module) process.exit(main(process.argv.slice(2)));
