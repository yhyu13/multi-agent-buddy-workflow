#!/usr/bin/env node
/**
 * harness/flow_check —— 车道校验（闸门 1）
 *
 * 拦三件事：
 *   ① 扇出超上限（maxLanes 1..5，且 lanes.length ≤ maxLanes）
 *   ② 车道文件集合相交（相交 = 必然互相覆盖，"恰好一个主人"就不成立）
 *   ③ 车道 glob 覆盖到黑名单（journey.md / AGENTS.md / package.json / .github/** 等）
 * 还查：id 唯一、task 非空且不是"同上"、accept 非空、globs 非空。
 *
 * 相交判定是**段级**的（保守偏严格）：把 glob 拆成段，`**` 可吞任意段，
 * 其余段用 glob→正则 互测；只有"确实能存在同一路径同时命中两边"才判相交。
 * 反例留在这里当文档：
 *   scripts/*.cjs  vs  scripts/harness/**  → 不相交（前者只匹配一层，且 *.cjs 匹配不到 harness）
 *   designs/**     vs  designs/x.md        → 相交（后者在前者内部）
 *
 * 用法：
 *   node scripts/harness/flow_check.cjs <flow.json>
 * 退出码：0 = 通过；1 = 有问题；2 = 用法/读文件失败
 */
'use strict';

const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

/** 任何车道都不得包含（高争用 or 全局生效，只归 PM） */
const BLACKLIST_GLOBS = [
  'journey.md',
  'AGENTS.md',
  'package.json',
  'package-lock.json',
  '.workflow.json',
  '.github/**',
  'scripts/git_gate_check.cjs',
];

const MAX_LANES_HARD = 5;

/** 归一化：反斜杠→正斜杠、去 ./ 前缀；以 `/` 结尾视作 `/**` */
function normalizeGlob(g) {
  let s = String(g).trim().replace(/\\/g, '/');
  if (s.startsWith('./')) s = s.slice(2);
  if (s.endsWith('/')) s += '**';
  return s;
}

/** glob → RegExp（支持 ** / * / ?；** 可跨分隔符） */
function globToRegExp(glob) {
  const g = normalizeGlob(glob);
  let out = '^';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return new RegExp(`${out}$`);
}

const hasWildcard = (s) => /[*?]/.test(s);

/** 单段兼容：两边能否匹配同一个"段字符串" */
function segCompatible(a, b) {
  if (a === '**' || b === '**') return true;
  const aw = hasWildcard(a);
  const bw = hasWildcard(b);
  if (!aw && !bw) return a === b;
  if (!aw) return globToRegExp(b).test(a);
  if (!bw) return globToRegExp(a).test(b);
  // 两边都含通配：用字面前缀 / 后缀排除不可能相交的组合
  // （原来无条件 true 会把 docs/*.md 与 docs/*.json 这种合法拆分误判成交叉——评审 R1 实测）
  const litPrefix = (s) => (/^[*?]/.test(s) ? '' : s.split(/[*?]/)[0]);
  const litSuffix = (s) => (/[*?]$/.test(s) ? '' : s.split(/[*?]/).pop());
  const pa = litPrefix(a); const pb = litPrefix(b);
  if (pa && pb && !pa.startsWith(pb) && !pb.startsWith(pa)) return false;
  const sa = litSuffix(a); const sb = litSuffix(b);
  if (sa && sb && !sa.endsWith(sb) && !sb.endsWith(sa)) return false;
  return true;
}

/** 两个 glob 是否存在至少一条共同路径 */
function globsIntersect(globA, globB) {
  const A = normalizeGlob(globA).split('/');
  const B = normalizeGlob(globB).split('/');
  const memo = new Map();
  const go = (i, j) => {
    const k = `${i},${j}`;
    if (memo.has(k)) return memo.get(k);
    let r;
    if (i === A.length && j === B.length) r = true;
    else if (i === A.length) r = B.slice(j).every((s) => s === '**');
    else if (j === B.length) r = A.slice(i).every((s) => s === '**');
    else if (A[i] === '**') r = go(i + 1, j) || go(i, j + 1);
    else if (B[j] === '**') r = go(i, j + 1) || go(i + 1, j);
    else if (segCompatible(A[i], B[j])) r = go(i + 1, j + 1);
    else r = false;
    memo.set(k, r);
    return r;
  };
  return go(0, 0);
}

/** 文件是否匹配某条 glob（含 `!` 排除，按顺序生效） */
function matchGlob(file, globs) {
  const f = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  let hit = false;
  for (const raw of globs) {
    const neg = raw.startsWith('!');
    const pat = normalizeGlob(neg ? raw.slice(1) : raw);
    if (globToRegExp(pat).test(f)) hit = !neg;
  }
  return hit;
}

/**
 * @returns {{ok:boolean, problems:{code:string,message:string,lanes?:string[]}[]}}
 */
function flowCheck(flow) {
  const problems = [];
  const push = (code, message, lanes) => problems.push({ code, message, ...(lanes ? { lanes } : {}) });

  const maxLanes = Number(flow && flow.maxLanes);
  const lanes = Array.isArray(flow && flow.lanes) ? flow.lanes : [];

  if (!Number.isInteger(maxLanes) || maxLanes < 1) {
    push('BAD_MAX_LANES', `maxLanes 必须是 ≥1 的整数，实际 ${JSON.stringify(flow && flow.maxLanes)}`);
  } else if (maxLanes > MAX_LANES_HARD) {
    push('LANE_TOO_MANY', `maxLanes=${maxLanes} 超过硬上限 ${MAX_LANES_HARD}`);
  }
  if (lanes.length > (Number.isInteger(maxLanes) ? maxLanes : MAX_LANES_HARD)) {
    push('LANE_TOO_MANY', `定义了 ${lanes.length} 条车道，超过 maxLanes=${maxLanes}`);
  }
  if (lanes.length === 0) push('EMPTY_LANE', 'lanes 为空：单 agent 请显式写一条"整刀"车道，不要留空');

  const seen = new Set();
  for (const lane of lanes) {
    const id = String((lane && lane.id) || '');
    if (!id) {
      push('BAD_LANE_ID', '车道缺少 id');
      continue;
    }
    if (seen.has(id)) push('DUP_LANE_ID', `车道 id 重复：${id}`);
    seen.add(id);

    const globs = Array.isArray(lane.globs) ? lane.globs.filter((g) => String(g).trim()) : [];
    if (!globs.length) push('EMPTY_GLOBS', `车道 ${id} 的 globs 为空`, [id]);

    for (const g of globs) {
      const bare = normalizeGlob(String(g).replace(/^!/, ''));
      for (const b of BLACKLIST_GLOBS) {
        if (globsIntersect(bare, b)) {
          push('BLACKLISTED_GLOB', `车道 ${id} 的 glob "${g}" 覆盖到黑名单路径 ${b}（只归 PM）`, [id]);
          break;
        }
      }
    }

    const task = String((lane && lane.task) || '').trim();
    if (!task) push('NO_TASK', `车道 ${id} 缺少 task`, [id]);
    else if (task.length > 200) push('TASK_TOO_LONG', `车道 ${id} 的 task ${task.length} 字，超过 200`, [id]);
    else if (/^(同上|见上|略|tbd|todo)$/i.test(task)) push('NO_TASK', `车道 ${id} 的 task 是占位词："${task}"`, [id]);

    const accept = Array.isArray(lane.accept) ? lane.accept.filter((a) => String(a).trim()) : [];
    if (!accept.length) push('NO_ACCEPT', `车道 ${id} 缺少 accept（验收坐标），无法判定"做完了"`, [id]);
  }

  // 两两相交（只报一次，按 id 对）
  for (let i = 0; i < lanes.length; i += 1) {
    for (let j = i + 1; j < lanes.length; j += 1) {
      const a = lanes[i];
      const b = lanes[j];
      const ag = (Array.isArray(a && a.globs) ? a.globs : []).map(String);
      const bg = (Array.isArray(b && b.globs) ? b.globs : []).map(String);
      const hit = [];
      for (const x of ag) {
        for (const y of bg) {
          if (globsIntersect(x.replace(/^!/, ''), y.replace(/^!/, ''))) hit.push(`${x} ∩ ${y}`);
        }
      }
      if (hit.length) {
        push('LANE_OVERLAP', `车道 ${a.id} 与 ${b.id} 的文件集合相交：${hit.join('; ')}`, [a.id, b.id]);
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

function usage() {
  console.error('用法：node scripts/harness/flow_check.cjs <flow.json>');
  console.error('  校验：车道数 ≤ maxLanes(≤5) · 两两不相交 · 无黑名单 glob · 每条有 task/accept');
}

function main(argv) {
  const file = argv[0];
  if (!file || file === '-h' || file === '--help') {
    usage();
    return 2;
  }
  let flow;
  try {
    flow = JSON.parse(readFileSync(resolve(file), 'utf8'));
  } catch (e) {
    console.error(`读不了 flow.json：${e.message}`);
    return 2;
  }
  const r = flowCheck(flow);
  if (r.ok) {
    const n = (flow.lanes || []).length;
    console.log(`✓ 车道校验通过（${n} 条车道，两两不相交，无黑名单 glob）`);
    return 0;
  }
  console.error(`✗ 车道校验失败：${r.problems.length} 项`);
  for (const p of r.problems) console.error(`  [${p.code}] ${p.message}`);
  return 1;
}

module.exports = {
  flowCheck,
  globToRegExp,
  globsIntersect,
  matchGlob,
  normalizeGlob,
  BLACKLIST_GLOBS,
  MAX_LANES_HARD,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
