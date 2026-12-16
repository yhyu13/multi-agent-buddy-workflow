#!/usr/bin/env node
/**
 * 模板自检：结构、镜像、占位配置、明显密钥与私有路径
 *
 * 用法：node scripts/check-template.cjs
 * 退出码：0 = 全过；1 = 有失败项
 */
'use strict';

const { existsSync, readFileSync, readdirSync, statSync } = require('node:fs');
const { join, relative, resolve } = require('node:path');

const ROOT = resolve(__dirname, '..');
const failures = [];
const passes = [];
const fail = (msg) => failures.push(msg);
const pass = (msg) => passes.push(msg);

function mustExist(rel) {
  if (existsSync(resolve(ROOT, rel))) pass('存在：' + rel);
  else fail('缺少必需文件：' + rel);
}

function readJson(rel) {
  try {
    return JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));
  } catch (e) {
    fail('JSON 无效：' + rel + ' —— ' + e.message);
    return null;
  }
}

/* 1. 必需文件 */
[
  'AGENTS.md', 'CLAUDE.md', 'README.md', '.workflow.json', 'journey.md',
  'docs/overview.md', 'docs/collaboration-playbook.md', 'docs/delivery-flow.md',
  'docs/multi-agent-orchestration.md', 'docs/review-protocol.md',
  'docs/evidence-and-reporting.md', 'docs/memory-and-journal.md',
  'docs/context-budget.md', 'docs/knowledge-capture.md', 'docs/security-and-privacy.md',
  'docs/prompts/lead-orchestrator.md', 'docs/prompts/lane-worker.md',
  'docs/prompts/independent-reviewer.md', 'docs/prompts/handoff.md',
  'scripts/git_gate_check.cjs', 'scripts/git_health_check.cjs',
  'scripts/install_git_hooks.cjs', 'scripts/git-hooks/pre-commit', 'scripts/git-hooks/pre-push',
  '.github/workflows/git-gate.yml', '.github/pull_request_template.md',
  '.github/ISSUE_TEMPLATE/task.md',
  'scripts/harness/flow_check.cjs', 'scripts/harness/state.cjs',
  'scripts/harness/packet_check.cjs', 'scripts/harness/lane_guard.cjs',
  'scripts/harness/fingerprint.cjs', 'scripts/harness/review_guard.cjs',
  'scripts/harness/ci_check.cjs', 'scripts/harness/journal.cjs',
  '.claude/skills/journey-keeper/scripts/add_entry.py',
].forEach(mustExist);

/* 2. 配置文件 */
const cfg = readJson('.workflow.json');
if (cfg) {
  if (!Array.isArray(cfg.expectedChecks) || cfg.expectedChecks.length === 0) fail('.workflow.json 缺少非空 expectedChecks');
  else pass('expectedChecks 配置：' + cfg.expectedChecks.join(', '));
  if (!Array.isArray(cfg.sensitivePaths) || cfg.sensitivePaths.length === 0) fail('.workflow.json 缺少非空 sensitivePaths');
  else pass('sensitivePaths 配置：' + cfg.sensitivePaths.length + ' 条');
  if (typeof cfg.mainBranch !== 'string' || !cfg.mainBranch.trim()) fail('.workflow.json 缺少 mainBranch');
  else pass('mainBranch：' + cfg.mainBranch);
  if (!existsSync(resolve(ROOT, cfg.journeyFile || 'journey.md'))) fail('journeyFile 不存在：' + cfg.journeyFile);
}
readJson('package.json');
readJson('.harness/examples/flow.example.json');

/* 3. AGENTS.md 行数上限 */
{
  const lines = readFileSync(resolve(ROOT, 'AGENTS.md'), 'utf8').replace(/\r\n?/g, '\n').split('\n').length;
  if (lines > 150) fail('AGENTS.md 超过 150 行：' + lines + ' 行（细节请移到 docs/）');
  else pass('AGENTS.md 行数：' + lines + '（≤150）');
}

/* 4. 双目录 skill 镜像 */
function listFiles(dir, base = dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p, base));
    else out.push(relative(base, p).replace(/\\/g, '/'));
  }
  return out.sort();
}
{
  const a = resolve(ROOT, '.claude/skills');
  const b = resolve(ROOT, '.agents/skills');
  const af = listFiles(a);
  const bf = listFiles(b);
  if (!af.length) fail('.claude/skills 为空');
  else {
    const onlyA = af.filter((f) => !bf.includes(f));
    const onlyB = bf.filter((f) => !af.includes(f));
    if (onlyA.length || onlyB.length) {
      fail('skill 镜像文件集合不一致：仅 .claude [' + onlyA.join(', ') + ']；仅 .agents [' + onlyB.join(', ') + ']');
    } else {
      let diff = 0;
      for (const f of af) {
        const ba = readFileSync(join(a, f));
        const bb = readFileSync(join(b, f));
        if (!ba.equals(bb)) { diff += 1; fail('skill 镜像内容不一致：' + f); }
      }
      if (!diff) pass('skill 双目录镜像一致（' + af.length + ' 个文件）');
    }
  }
}

/* 5. 明显密钥 / 私有绝对路径扫描 */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.worktrees', '.cindy-worktrees', 'tmp', 'runs', '.claude']);
const TEXT_EXT = /\.(md|json|js|cjs|mjs|py|sh|yml|yaml|txt|ps1|bat)$/i;
const SECRET_PATTERNS = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, name: 'private key block' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, name: 'AWS access key shape' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, name: 'GitHub token shape' },
  { re: /\bsk-[A-Za-z0-9_-]{20,}\b/, name: 'API key shape (sk-)' },
  { re: /\b(AIza[0-9A-Za-z_-]{35})\b/, name: 'Google API key shape' },
  { re: /(?:[A-Za-z]:[\\/]Users[\\/]|\/Users\/[^/\s]+\/|\/home\/[^/\s]+\/)/, name: 'absolute user path' },
];
let scanned = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === 'runs' && dir.replace(/\\/g, '/').endsWith('.harness')) continue;
      walk(p);
    } else if (TEXT_EXT.test(name)) {
      scanned += 1;
      const content = readFileSync(p, 'utf8');
      for (const { re, name: label } of SECRET_PATTERNS) {
        if (re.test(content)) fail('疑似敏感内容（' + label + '）：' + relative(ROOT, p).replace(/\\/g, '/'));
      }
    }
  }
}
walk(ROOT);
pass('已扫描文本文件：' + scanned + ' 个');

/* 6. 结果 */
for (const m of passes) console.log('  ✓ ' + m);
for (const m of failures) console.log('  ✗ ' + m);
console.log('\nPASS ' + passes.length + ' · FAIL ' + failures.length);
process.exit(failures.length ? 1 : 0);
