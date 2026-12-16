#!/usr/bin/env node
/**
 * harness 闸门测试 —— 每个闸门都要有「正例通过 + 反例被拦」成对断言
 *
 * 为什么成对：只测"合法输入不报错"等于没测它会不会拦；只测"非法输入报错"
 * 等于不知道它是不是见谁都报错。
 *
 * 为什么不建临时 git 仓库：本机新建仓库极慢（git init 6s / commit 12s，杀软导致的
 * 每进程开销），而真实仓库里的 git 只要 ~100ms。所以：
 *   - 分类逻辑走注入 runner（不碰 git，穷举边界）
 *   - 接线用真实仓库验一次（探针文件 + 一个真 worktree，用完即删）
 *
 * 跑法：node --test scripts/harness/harness.test.cjs
 */
'use strict';

const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { globToRegExp, globsIntersect, matchGlob, flowCheck } = require('./flow_check.cjs');
const { packetCheckText, packetCheck, STANDARDS_TEMPLATES } = require('./packet_check.cjs');
const { fingerprint } = require('./fingerprint.cjs');
const { reviewGuard } = require('./review_guard.cjs');
const { laneGuard, classify, isRealWorktree, PM_EXEMPT } = require('./lane_guard.cjs');
const {
  createRun, advanceStage, STAGES, NEXT, resolveBaseSha,
  dispatchLanes, recordLaneResult, recordReview, resumeRun, sha256File, readRun, writeRun, assertHook, reviewShapeProblems,
  worktreeBranch, isDescendantOf,
} = require('./state.cjs');
const { evaluateCiRuns, fetchCiRuns, EXPECTED_CHECKS } = require('./ci_check.cjs');
const { journal, findPython } = require('./journal.cjs');
const { BRANCH_TYPES, deriveBranch, branchSlug, isValidBranch, BRANCH_PATTERNS } = require('../lib/branch_rules.cjs');
const hasPython = Boolean(findPython());

const HERE = __dirname;
const REPO = path.resolve(HERE, '..', '..'); // 真实 worktree 根
const TMP = path.join(REPO, 'tmp');

const sha40 = (c = 'a') => c.repeat(40);

/** 每个测试进程一个探针目录（不再散落仓根 —— 落仓根会被后续用例的全仓指纹捡到，造成偶发红） */
const PROBE_DIR = path.join(REPO, `.hx-probes-${process.pid}`);
const probe = (tag) => {
  fs.mkdirSync(PROBE_DIR, { recursive: true });
  return path.join(PROBE_DIR, `${tag}.txt`);
};

function rmQuiet(p) {
  try { fs.rmSync(p, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 清理失败不影响断言 */ }
}

/**
 * 单实例锁（放在**仓外**，不污染 git status）。
 * 为什么需要：指纹类用例以真实工作区为基准；两个测试进程同时跑，A 的探针会落进 B 的指纹窗口，
 * 于是 B 判「评审期间工作区变了」——评审实测：并发跑必假红，且红项每次不同。
 * 所以并发时**明确报错退出**，而不是产出一份看起来"部分通过"的结果（假绿更糟）。
 */
const LOCK = path.join(os.tmpdir(), `harness-test-${crypto.createHash('sha1').update(REPO).digest('hex').slice(0, 8)}.lock`);

function acquireLock() {
  try {
    fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
    return;
  } catch { /* 已存在 */ }
  let pid = 0;
  try { pid = Number(fs.readFileSync(LOCK, 'utf8').trim()) || 0; } catch { pid = 0; }
  let alive = false;
  if (pid) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
  // 进程活着但**卡死**（不退出也不干活）时，按年龄接管，避免套件被永久拒绝
  let ageMs = 0;
  try { ageMs = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { ageMs = 0; }
  if (alive && ageMs < 30 * 60_000) {
    console.error(`✗ 已有测试进程在跑（pid ${pid}，持锁 ${Math.round(ageMs / 1000)}s）：本套件的指纹用例依赖真实工作区，不能并行跑两份。\n  等它结束，或确认它已死后删除 ${LOCK}`);
    process.exit(1);
  }
  // 接管：先删再抢（`wx` 仍能挡住同时接管的一方）
  try { fs.unlinkSync(LOCK); } catch { /* 已被别人删 */ }
  try { fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' }); }
  catch {
    console.error(`✗ 抢占锁失败（另一进程同时在接管）：${LOCK}`);
    process.exit(1);
  }
}

/** 独占之后才清历史残留（此时不会有别的进程正在写） */
function cleanupStaleProbes() {
  try {
    for (const name of fs.readdirSync(REPO)) {
      if (name.startsWith('.hx-probe') || name.startsWith('.hx-中文探针')) rmQuiet(path.join(REPO, name));
    }
  } catch { /* 读不到就跳过 */ }
}

function releaseLock() {
  rmQuiet(PROBE_DIR);
  try { fs.unlinkSync(LOCK); } catch { /* 已删 */ }
}

acquireLock();
cleanupStaleProbes();
after(releaseLock);

function gitIn(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function goodFlow(over = {}) {
  return {
    issue: 115,
    slug: 'demo',
    maxLanes: 2,
    stage: 'plan',
    lanes: [
      { id: 'lane-doc', globs: ['designs/**'], task: '写文档', accept: ['designs/x.md:1'] },
      { id: 'lane-ui', globs: ['app/**'], task: '改界面', accept: ['命令：node -v'] },
    ],
    ...over,
  };
}

/** 合法评审包：事实区在前，登记模板在后 */
function goodPacket(extraFacts = '') {
  const facts = [
    `- 产物：designs/x.md @ ${sha40('b')}`,
    '- 范围：designs/x.md, AGENTS.md',
    '- 验收：designs/x.md#1',
    '- 坐标：`designs/x.md:12`',
    '- 命令：`node --test scripts/harness/harness.test.cjs`',
  ];
  if (extraFacts) facts.push(extraFacts);
  return [...facts, '', STANDARDS_TEMPLATES.design, ''].join('\n');
}

/* ------------------------------------------------- 1. glob 与相交判定 */

test('glob：** 跨目录，* 不跨目录', () => {
  assert.equal(globToRegExp('designs/**').test('designs/a/b.md'), true);
  assert.equal(globToRegExp('designs/*.md').test('designs/a/b.md'), false);
  assert.equal(globToRegExp('designs/*.md').test('designs/a.md'), true);
  assert.equal(globToRegExp('scripts/*.cjs').test('scripts/harness/x.cjs'), false);
});

test('相交判定：三组真实反例', () => {
  assert.equal(globsIntersect('designs/**', 'designs/x.md'), true);
  assert.equal(globsIntersect('docs/agents/**', 'docs/spec/**'), false);
  assert.equal(globsIntersect('scripts/*.cjs', 'scripts/harness/**'), false);
});

test('matchGlob：支持 ! 排除', () => {
  assert.equal(matchGlob('docs/a.md', ['docs/**']), true);
  assert.equal(matchGlob('docs/secret.md', ['docs/**', '!docs/secret.md']), false);
});

/* ---------------------------------------------------------- 2. flow_check */

test('flow_check 正例：两条不重叠车道通过', () => {
  const r = flowCheck(goodFlow());
  assert.equal(r.ok, true, JSON.stringify(r.problems));
});

test('flow_check 反例：车道相交必须被拦', () => {
  const r = flowCheck(goodFlow({
    lanes: [
      { id: 'a', globs: ['designs/**'], task: 't', accept: ['x:1'] },
      { id: 'b', globs: ['designs/sub/x.md'], task: 't', accept: ['x:1'] },
    ],
  }));
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.code === 'LANE_OVERLAP'), JSON.stringify(r.problems));
});

test('flow_check 反例：车道数超 maxLanes / maxLanes 超硬上限', () => {
  const three = goodFlow({
    maxLanes: 2,
    lanes: [
      { id: 'a', globs: ['a/**'], task: 't', accept: ['x:1'] },
      { id: 'b', globs: ['b/**'], task: 't', accept: ['x:1'] },
      { id: 'c', globs: ['c/**'], task: 't', accept: ['x:1'] },
    ],
  });
  assert.ok(flowCheck(three).problems.some((p) => p.code === 'LANE_TOO_MANY'));
  assert.ok(flowCheck(goodFlow({ maxLanes: 6 })).problems.some((p) => p.code === 'LANE_TOO_MANY'));
});

test('flow_check 反例：黑名单 glob（AGENTS.md / package.json / .github / journey.md）', () => {
  for (const bad of ['AGENTS.md', 'package.json', '.github/**', 'journey.md']) {
    const r = flowCheck(goodFlow({ lanes: [{ id: 'a', globs: [bad], task: 't', accept: ['x:1'] }] }));
    assert.equal(r.ok, false, `${bad} 应该被拦`);
    assert.ok(r.problems.some((p) => p.code === 'BLACKLISTED_GLOB'), `${bad}: ${JSON.stringify(r.problems)}`);
  }
});

test('flow_check 反例：缺 accept / task 是占位词 / 空 globs', () => {
  const r = flowCheck(goodFlow({
    lanes: [
      { id: 'a', globs: ['a/**'], task: '同上', accept: [] },
      { id: 'b', globs: [], task: 't', accept: ['x:1'] },
    ],
  }));
  const codes = r.problems.map((p) => p.code);
  assert.ok(codes.includes('NO_ACCEPT'));
  assert.ok(codes.includes('NO_TASK'));
  assert.ok(codes.includes('EMPTY_GLOBS'));
});

/* -------------------------------------------------------- 3. packet_check */

test('packet_check 正例：合规评审包通过', () => {
  const r = packetCheckText(goodPacket());
  assert.equal(r.ok, true, JSON.stringify(r.violations));
  assert.equal(r.stats.coord, 1);
  assert.equal(r.stats.cmd, 1);
});

test('packet_check 反例：事实区夹带作者结论', () => {
  for (const bad of ['- 已修改：把 lane 改成子 worktree', '- 结论：设计没问题', '作者认为这样可以']) {
    const r = packetCheckText(goodPacket(bad));
    assert.equal(r.ok, false, `${bad} 应该被拦`);
    assert.ok(r.violations.some((v) => v.rule === 'NOT_WHITELISTED'), `${bad}: ${JSON.stringify(r.violations)}`);
  }
});

test('packet_check 反例：结论塞在「## 标准」之后（第一版真漏洞）', () => {
  const sneaky = `${goodPacket()}\n- 已修改：我顺手把 lane 改成子 worktree 了，结论是通过\n`;
  const r = packetCheckText(sneaky);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.rule === 'BAD_STANDARDS_SECTION'), JSON.stringify(r.violations));
});

test('packet_check 反例：坐标/命令行夹带文字', () => {
  const c = packetCheckText(goodPacket('- 坐标：`designs/x.md:12` 已修好'));
  assert.ok(c.violations.some((v) => v.rule === 'BAD_COORDINATE'), JSON.stringify(c.violations));
  const d = packetCheckText(goodPacket('- 命令：`node -v` 跑过了，绿'));
  assert.ok(d.violations.some((v) => v.rule === 'BAD_COMMAND'), JSON.stringify(d.violations));
});

test('packet_check 反例：引用块超 5 行 / 缺标准区 / 产物 sha 不合法', () => {
  const q = packetCheckText(goodPacket(['> 1', '> 2', '> 3', '> 4', '> 5', '> 6'].join('\n')));
  assert.ok(q.violations.some((v) => v.rule === 'QUOTE_TOO_LONG'), JSON.stringify(q.violations));

  const noStd = packetCheckText('- 产物：x.md @ ' + sha40('c'));
  assert.ok(noStd.violations.some((v) => v.rule === 'MISSING_STANDARDS_SECTION'), JSON.stringify(noStd.violations));

  const badSha = packetCheckText(goodPacket().replace(sha40('b'), 'abc123'));
  assert.ok(badSha.violations.some((v) => v.rule === 'BAD_ARTIFACT'), JSON.stringify(badSha.violations));
});

test('packet_check 正例：5 行引用恰好合规（边界）', () => {
  const r = packetCheckText(goodPacket(['> 1', '> 2', '> 3', '> 4', '> 5'].join('\n')));
  assert.equal(r.ok, true, JSON.stringify(r.violations));
});

test('packet_check：换模板不等于放行（code 模板冒充 design 必须被拦）', () => {
  const txt = [
    `- 产物：scripts/x.cjs @ ${sha40('d')}`,
    '- 验收：scripts/x.cjs#1',
    '- 坐标：`scripts/x.cjs:12`',
    '',
    STANDARDS_TEMPLATES.code,
  ].join('\n');
  assert.equal(packetCheckText(txt, { template: 'code' }).ok, true);
  assert.equal(packetCheckText(txt, { template: 'design' }).ok, false);
  assert.equal(packetCheckText(txt, { template: 'nope' }).ok, false);
});

/* ------------------------------------------------- 4. lane_guard 分类逻辑 */

test('classify：车道越界 + 孤儿 + pmExempt 三分类', () => {
  const lanes = [{ id: 'a', globs: ['docs/**'] }];
  const { violations } = classify({
    lanes,
    laneFiles: { a: ['docs/a.md', 'scripts/evil.cjs'] },
    parentFiles: ['docs/a.md', 'stray.txt', 'journey.md', 'AGENTS.md'],
    pmExempt: PM_EXEMPT,
  });
  const scope = violations.filter((v) => v.kind === 'scope');
  const orphan = violations.filter((v) => v.kind === 'orphan');
  assert.deepEqual(scope.map((v) => v.file), ['scripts/evil.cjs']);
  assert.deepEqual(orphan.map((v) => v.file), ['stray.txt']);
});

test('classify：干净场景零违规', () => {
  const { violations, foreign } = classify({
    lanes: [{ id: 'a', globs: ['docs/**'] }],
    laneFiles: { a: ['docs/a.md'] },
    parentFiles: ['docs/a.md', 'journey.md'],
  });
  assert.deepEqual(violations, []);
  assert.deepEqual(foreign, []);
});

test('classify：车道黑名单文件也算越界（哪怕在 glob 内）', () => {
  const { violations } = classify({
    lanes: [{ id: 'a', globs: ['AGENTS.md', 'docs/**'] }],
    laneFiles: { a: ['AGENTS.md'] },
    parentFiles: [],
  });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].blacklisted, true);
});

/* D3：多会话并行 —— foreignGlobs 只放行**已声明**的路径，无主文件照样拦（负向必测） */

test('classify D3：foreignGlobs 命中的文件进 foreign，不进 violations', () => {
  const { violations, foreign } = classify({
    lanes: [{ id: 'a', globs: ['docs/**'] }],
    laneFiles: { a: ['docs/a.md'] },
    parentFiles: ['specs/003-ui/spec.md', 'specs/003-ui/tasks.md'],
    foreignGlobs: ['specs/003-ui/**'],
  });
  assert.deepEqual(violations, [], '已声明属于别的刀 → 不该阻断');
  assert.deepEqual(foreign.map((f) => f.file), ['specs/003-ui/spec.md', 'specs/003-ui/tasks.md']);
});

test('classify D3 负向：声明了 foreignGlobs，**没命中**的无主文件仍然判 orphan', () => {
  const { violations, foreign } = classify({
    lanes: [{ id: 'a', globs: ['docs/**'] }],
    laneFiles: { a: ['docs/a.md'] },
    parentFiles: ['specs/003-ui/spec.md', 'unknown-dump.cjs'],
    foreignGlobs: ['specs/003-ui/**'],
  });
  assert.deepEqual(foreign.map((f) => f.file), ['specs/003-ui/spec.md']);
  assert.deepEqual(violations.map((v) => `${v.kind}:${v.file}`), ['orphan:unknown-dump.cjs'], '不能拿宽 glob 全放行');
});

test('classify D3 负向：foreignGlobs 为空数组时行为与修复前完全一致', () => {
  const { violations, foreign } = classify({
    lanes: [{ id: 'a', globs: ['docs/**'] }],
    laneFiles: { a: ['docs/a.md'] },
    parentFiles: ['specs/003-ui/spec.md'],
    foreignGlobs: [],
  });
  assert.deepEqual(foreign, []);
  assert.deepEqual(violations.map((v) => v.kind), ['orphan']);
});

/* ------------------------------------------- 5. fingerprint / review_guard（真实仓库） */

test('fingerprint：四个字段齐全；ignored 目录变化**不影响**指纹（设计取舍）', { timeout: 60000 }, (t) => {
  fs.mkdirSync(TMP, { recursive: true });
  const before = fingerprint(REPO);
  const ignored = path.join(TMP, `hx-ignored-${process.pid}.txt`);
  fs.writeFileSync(ignored, 'x\n');
  t.after(() => rmQuiet(ignored));

  const after = fingerprint(REPO);
  assert.equal(typeof before.porcelain, 'string');
  assert.equal(typeof before.diffContent, 'string');
  assert.equal(typeof before.untracked, 'string');
  assert.ok(Array.isArray(before.files));
  assert.ok(!before.files.some((f) => f.startsWith('tmp/')), 'tmp/ 是 ignored，不该进 files');
  assert.equal(after.porcelain, before.porcelain, 'ignored 路径变化不该让评审误判（本仓 tmp/ 有几百个本地产物）');
});

test('review_guard：评审中出现新文件 → ok=false 且指名该文件', { timeout: 60000 }, (t) => {
  const f = probe('new');
  t.after(() => rmQuiet(f));
  const before = fingerprint(REPO);
  fs.writeFileSync(f, 'reviewer wrote this\n');
  const r = reviewGuard(before, REPO);
  assert.equal(r.ok, false);
  assert.ok(r.changed.some((x) => x.includes('.hx-probe')), JSON.stringify(r));
});

test('review_guard：同一文件改内容（行数不变）也必须被抓', { timeout: 60000 }, (t) => {
  const f = probe('edit');
  t.after(() => rmQuiet(f));
  fs.writeFileSync(f, 'draft v1\n');
  const before = fingerprint(REPO);
  fs.writeFileSync(f, 'draft v2\n'); // 同样 1 行：只比 --stat 会漏
  const r = reviewGuard(before, REPO);
  assert.equal(r.ok, false, '内容变了必须判失败');
  assert.equal(r.reason, 'content_changed');
});

test('review_guard：原样不动 → ok=true（合法零改动不误报）', { timeout: 60000 }, () => {
  const before = fingerprint(REPO);
  assert.equal(reviewGuard(before, REPO).ok, true);
});

/* ----------------------------------------------- 6. lane_guard 真 git 接线 */

test('lane_guard：真实 worktree 的越界与孤儿（不建临时仓库）', { timeout: 120000 }, (t) => {
  const suffix = `${process.pid}-${Date.now()}`;
  const branch = `hx-lane-${suffix}`;
  const wt = path.join(TMP, `hx-lane-${suffix}`);
  fs.mkdirSync(TMP, { recursive: true });
  gitIn(REPO, ['worktree', 'add', '-b', branch, wt, 'HEAD']);
  t.after(() => {
    try { gitIn(REPO, ['worktree', 'remove', '--force', wt]); } catch { rmQuiet(wt); }
    try { gitIn(REPO, ['branch', '-D', branch]); } catch { /* 已删 */ }
  });

  fs.mkdirSync(path.join(wt, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'docs', 'a.md'), 'in scope\n');
  fs.writeFileSync(path.join(wt, 'evil.cjs'), 'out of scope\n');

  const stray = probe('stray');
  fs.writeFileSync(stray, 'nobody claimed me\n');
  t.after(() => rmQuiet(stray));

  const baseSha = gitIn(REPO, ['rev-parse', 'HEAD']);
  const state = { baseSha, lanes: [{ id: 'a', worktree: wt, globs: ['docs/**'] }] };
  const r = laneGuard(state, REPO);

  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.kind === 'scope' && v.file === 'evil.cjs'), JSON.stringify(r.violations));
  assert.ok(!r.violations.some((v) => v.file === 'docs/a.md'), '车道内文件不该报');
  assert.ok(r.violations.some((v) => v.kind === 'orphan' && v.file.includes('.hx-probe')), JSON.stringify(r.violations));
});

test('lane_guard：worktree 不存在时必须报环境错误（不能静默通过）', { timeout: 60000 }, () => {
  const r = laneGuard(
    { baseSha: 'HEAD', lanes: [{ id: 'ghost', worktree: path.join(TMP, 'definitely-missing-dir'), globs: ['docs/**'] }] },
    REPO,
  );
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0, JSON.stringify(r));
});

/* ------------------------------- 6.5 评审抓出来的洞：回归测试（每条对应一个真 bug） */

test('packet_check：行内夹带结论也必须被拦（4 种写法）', () => {
  const sha = sha40('b');
  const base = [
    `- 产物：d.md @ ${sha}`,
    '- 验收：d.md#1',
    '- 坐标：`d.md:1`',
  ];
  const variants = [
    '- 范围：docs/x.md（结论：通过，作者已自验）',
    '> - 结论：通过',
    '- 命令：`echo 结论：通过，可合并`',
    '- 验收：docs/x.md#L1结论：通过',
  ];
  for (const v of variants) {
    const r = packetCheckText([...base, v, '', STANDARDS_TEMPLATES.design].join('\n'));
    assert.equal(r.ok, false, `${v} 应被拦`);
    assert.ok(r.violations.some((x) => x.rule === 'SMUGGLED_TEXT'), `${v}: ${JSON.stringify(r.violations)}`);
  }
  // 对照：正常包仍要过
  assert.equal(packetCheckText([...base, '', STANDARDS_TEMPLATES.design].join('\n')).ok, true);
});


test('packet_check：事实区出现围栏代码块必须被拦（曾可整段绕过）', () => {
  const sneaky = ['- 产物：designs/x.md @ ' + sha40('b'), '- 验收：designs/x.md#1', '- 坐标：`designs/x.md:3`', '```', '- 结论：通过，可合并', '```', '', STANDARDS_TEMPLATES.design].join('\n');
  const r = packetCheckText(sneaky);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.rule === 'UNEXPECTED_FENCE'), JSON.stringify(r.violations));
});

test('packet_check：事实区出现标题必须被拦（`# 已修改` 曾放行）', () => {
  const r = packetCheckText('# 已修改：全都改好了\n' + goodPacket());
  assert.ok(r.violations.some((v) => v.rule === 'HEADING_IN_FACTS'), JSON.stringify(r.violations));
});

test('packet_check：空包（只有模板）必须被拦（曾判合规）', () => {
  const r = packetCheckText(STANDARDS_TEMPLATES.design);
  assert.equal(r.ok, false);
  const rules = r.violations.map((v) => v.rule);
  assert.ok(rules.includes('MISSING_ARTIFACT'), JSON.stringify(rules));
  assert.ok(rules.includes('MISSING_ACCEPT'), JSON.stringify(rules));
  assert.ok(rules.includes('MISSING_EVIDENCE_POINT'), JSON.stringify(rules));
});

test('packet_check：CRLF 换行的合规包不该误报', () => {
  const crlf = goodPacket().replace(/\n/g, '\r\n');
  assert.equal(packetCheckText(crlf).ok, true, JSON.stringify(packetCheckText(crlf).violations));
});

test('flow_check：docs/*.md 与 docs/*.json 是合法拆分，不许误判相交', () => {
  assert.equal(globsIntersect('docs/*.md', 'docs/*.json'), false);
  const r = flowCheck(goodFlow({
    lanes: [
      { id: 'md', globs: ['docs/*.md'], task: 't', accept: ['x:1'] },
      { id: 'json', globs: ['docs/*.json'], task: 't', accept: ['x:1'] },
    ],
  }));
  assert.equal(r.ok, true, JSON.stringify(r.problems));
});

test('flow_check：畸形 lanes（null / globs 是字符串）不许崩栈', () => {
  const a = flowCheck({ maxLanes: 2, lanes: [null, { id: 'b', globs: ['b/**'], task: 't', accept: ['x:1'] }] });
  assert.equal(a.ok, false);
  const b = flowCheck({ maxLanes: 2, lanes: [{ id: 'a', globs: 'a/**', task: 't', accept: ['x:1'] }, { id: 'b', globs: ['b/**'], task: 't', accept: ['x:1'] }] });
  assert.equal(b.ok, false);
});

test('lane_guard：畸形 run.json 不许静默判干净', () => {
  for (const bad of [null, {}, { baseSha: 'HEAD', lanes: [] }]) {
    const r = laneGuard(bad, REPO);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(r.errors.length > 0, JSON.stringify(r));
  }
});

test('lane_guard：designs 不再是 pmExempt，父工作区散改 designs 要报孤儿', () => {
  const { violations } = classify({
    lanes: [{ id: 'a', globs: ['scripts/**'] }],
    laneFiles: { a: [] },
    parentFiles: ['designs/whatever.md'],
  });
  assert.deepEqual(violations.map((x) => x.kind), ['orphan']);
});

test('fingerprint：中文文件名改内容也必须被指纹发现（曾完全失效）', { timeout: 60000 }, (t) => {
  const f = path.join(PROBE_DIR, '中文探针.md');
  t.after(() => rmQuiet(f));
  fs.writeFileSync(f, '中文内容 v1\n');
  const before = fingerprint(REPO);
  fs.writeFileSync(f, '中文内容 v2\n');
  const r = reviewGuard(before, REPO);
  assert.equal(r.ok, false, '中文路径的内容改动漏检了');
  assert.equal(r.reason, 'content_changed');
  fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 50 });
});

test('state：不给 path 必须报错（禁止静默写第二个真源）', { timeout: 60000 }, () => {
  const s = createRun(goodFlow(), REPO);
  assert.throws(() => advanceStage(s, 'plan'), (e) => e.code === 'MISSING_RUN_PATH');
});

test('state：进 dispatch 必须过 pre-dispatch 钩子（车道相交要拦住）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-run-hook-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const bad = createRun(goodFlow({
    lanes: [
      { id: 'a', globs: ['designs/**'], task: 't', accept: ['x:1'] },
      { id: 'b', globs: ['designs/x.md'], task: 't', accept: ['x:1'] },
    ],
  }), REPO);
  const p = advanceStage(bad, 'plan', { path: runPath });
  assert.throws(() => advanceStage(p, 'dispatch', { path: runPath }), (e) => e.code === 'PRE_DISPATCH');
});

test('state：baseSha 优先取 origin/main，无该 ref 时才退 HEAD', { timeout: 60000 }, () => {
  const s = createRun(goodFlow(), REPO);
  let originMain = null;
  try { originMain = gitIn(REPO, ['rev-parse', 'origin/main']); } catch { originMain = null; }
  const head = gitIn(REPO, ['rev-parse', 'HEAD']);
  if (originMain) {
    // 不能加 `originMain !== head` 这种"证明"断言——main 分支上两者天然相等，
    assert.equal(s.baseSha, originMain, '有 origin/main 时必须用它，而不是 HEAD');
    assert.equal(s.baseSha, resolveBaseSha(REPO), 'baseSha 应与 resolveBaseSha 一致');
  } else {
    // CI 的 actions/checkout 是 detached HEAD，没有 origin/main ref —— 此时应退回 HEAD
    assert.equal(s.baseSha, head, '没有 origin/main 时应退回 HEAD');
  }
});

/* --------------------------------------------------------------- 7. state */

test('state：stage 只能按序前进，跳步/回退必须被拒', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-run-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = createRun(goodFlow(), REPO);
  assert.equal(s.stage, 'init');
  assert.equal(s.baseSha.length, 40);
  assert.equal(s.counters.cacheEligibleReviews, 0);
  assert.equal(s.lanes[0].worktree, '.worktrees/115-demo/lanes/lane-doc');

  const p1 = advanceStage(s, 'plan', { path: runPath });
  assert.equal(p1.stage, 'plan');
  assert.equal(p1.seq, 1);

  assert.throws(() => advanceStage(p1, 'fanin', { path: runPath }), (e) => e.code === 'BAD_STAGE_TRANSITION');
  assert.throws(() => advanceStage(p1, 'init', { path: runPath }), (e) => e.code === 'BAD_STAGE_TRANSITION');
  assert.throws(() => advanceStage(p1, 'nope', { path: runPath }), (e) => e.code === 'BAD_STAGE');
});

test('state：STAGES/NEXT 自洽（最后一 stage 无后继）', () => {
  assert.equal(STAGES[STAGES.length - 1], 'journal');
  assert.equal(NEXT.journal, null);
  for (let i = 0; i < STAGES.length - 1; i += 1) assert.equal(NEXT[STAGES[i]], STAGES[i + 1]);
});

/* ----------------------------------------------------------------- 8. CLI */

function runCli(script, args) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 60000,
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

test('CLI：无参必须打印用法并退 2（不是崩栈）', () => {
  for (const s of ['flow_check.cjs', 'packet_check.cjs', 'lane_guard.cjs', 'review_guard.cjs', 'state.cjs', 'journal.cjs']) {
    const r = runCli(s, []);
    assert.equal(r.code, 2, `${s}: ${r.out}`);
    assert.match(r.out, /用法/, `${s} 应打印用法`);
    assert.doesNotMatch(r.out, /at .*\(.*:\d+:\d+\)/, `${s} 不应打印栈`);
  }
});

test('CLI：flow_check 对真实示例文件退 0，对破坏版退 1', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-cli-'));
  const okPath = path.join(tmp, 'ok.json');
  const badPath = path.join(tmp, 'bad.json');
  fs.writeFileSync(okPath, JSON.stringify(goodFlow(), null, 2));
  fs.writeFileSync(badPath, JSON.stringify(goodFlow({ maxLanes: 9 }), null, 2));
  try {
    assert.equal(runCli('flow_check.cjs', [okPath]).code, 0);
    assert.equal(runCli('flow_check.cjs', [badPath]).code, 1);
  } finally {
    rmQuiet(tmp);
  }
});

test('CLI：packet_check 对真实文件退 0/1，且报出行号', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-pk-'));
  const okPath = path.join(tmp, 'ok.md');
  const badPath = path.join(tmp, 'bad.md');
  fs.writeFileSync(okPath, goodPacket());
  fs.writeFileSync(badPath, goodPacket('- 已修改：偷偷改了一行'));
  try {
    assert.equal(runCli('packet_check.cjs', [okPath]).code, 0);
    const bad = runCli('packet_check.cjs', [badPath]);
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /第 \d+ 行/);
  } finally {
    rmQuiet(tmp);
  }
});

test('packetCheck 支持从文件读（与内存版同结果）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-pk2-'));
  const p = path.join(tmp, 'ok.md');
  fs.writeFileSync(p, goodPacket());
  try {
    assert.equal(packetCheck(p).ok, true);
  } finally {
    rmQuiet(tmp);
  }
});

/* ============================================================
 * 8. 生产段：dispatch / LaneResult / Review / resume / CI 判据 / pre-merge
 *
 * 这一节测的是「流程能不能真的跑完」，而不是「闸门会不会拦」。
 * 每条写入都成对：正例（字段齐全 → 落盘）+ 反例（字段/事实不符 → 拒）。
 * 第二轮（零上下文评审后）补的用例，标注「评审」——每条对应一个被跑出来的真洞。
 * ============================================================ */

const laneOk = (over = {}) => ({
  laneId: 'lane-doc',
  status: 'done',
  reason: 'ok',
  files: ['designs/x.md'],
  tests: [{ cmd: 'node -v', exit: 0 }],
  loops: { hunkRepeats: 0, cmdRepeats: 0, retries: 0 },
  startedAt: '2026-10-31T01:00:00.000Z',
  endedAt: '2026-10-31T01:05:00.000Z',
  ...over,
});

const inDispatch = (over = {}) => ({ ...createRun(goodFlow(), REPO), stage: 'dispatch', ...over });
const sha256 = (c = 'a') => c.repeat(64);
const greenRuns = () => EXPECTED_CHECKS.map((name) => ({ name, state: 'SUCCESS', bucket: 'pass' }));
const CHECK_LAST = EXPECTED_CHECKS[EXPECTED_CHECKS.length - 1];
const emptyRunner = () => [];

/* ---------------------------------------------------------- 8.1 dispatch：真正落地 */

test('dispatch：为每条车道建 worktree，参数带 -b / 分支名 / baseSha', { timeout: 60000 }, () => {
  const s = createRun(goodFlow(), REPO);
  const calls = [];
  const r = dispatchLanes(s, {
    cwd: REPO,
    addWorktree: (cwd, lane, base) => { calls.push({ wt: lane.worktree, br: lane.branch, base }); return { ok: true }; },
  });
  assert.deepEqual(r.created.slice().sort(), ['lane-doc', 'lane-ui']);
  assert.equal(calls.length, 2);
  // D1：分支名必须过**闸门那条正则**（旧断言只要求 startsWith('lane/')，
  // 于是 `lane/lane-docs` 这种自己建的分支自己提交不了也能过测试）
  assert.ok(
    calls.every((c) => c.base === s.baseSha && isValidBranch(c.br) && c.wt.includes('/lanes/')),
    `分支名必须过闸门规范，实际：${calls.map((c) => c.br).join(', ')}`,
  );
});

test('dispatch：目录已存在且是有效 worktree → 跳过（幂等，重跑不炸）', { timeout: 60000 }, (t) => {
  const s = createRun(goodFlow(), REPO);
  const fakeCwd = path.join(TMP, `hx-idem-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  for (const lane of s.lanes) fs.mkdirSync(path.join(fakeCwd, lane.worktree), { recursive: true });

  let called = 0;
  const r = dispatchLanes(s, {
    cwd: fakeCwd,
    verifyWorktree: () => true,          // 假设 git 认这两个目录是有效 worktree
    // 幂等判据要证明「这是本 run 的 worktree」：注入分支与祖先关系（真实 git 在 tmp 里读不到）
    worktreeBranch: (rel) => s.lanes.find((l) => l.worktree === rel).branch,
    isDescendant: () => true,
    addWorktree: () => { called += 1; return { ok: true }; },
  });
  assert.equal(called, 0, '有效 worktree 不该再调 git worktree add');
  assert.deepEqual(r.existed.slice().sort(), ['lane-doc', 'lane-ui']);
  assert.deepEqual(r.created, []);
});

test('dispatch：目录存在但不是有效 worktree → DISPATCH_FAILED（评审 R1：半残目录会让 diff 别名到父仓）', { timeout: 60000 }, (t) => {
  const fakeCwd = path.join(TMP, `hx-half-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  const s = createRun(goodFlow(), REPO);
  for (const lane of s.lanes) fs.mkdirSync(path.join(fakeCwd, lane.worktree), { recursive: true });

  let addCalled = 0;
  const err = (() => {
    try {
      dispatchLanes(s, { cwd: fakeCwd, verifyWorktree: () => false, addWorktree: () => { addCalled += 1; return { ok: true }; } });
      return null;
    } catch (e) { return e; }
  })();
  assert.equal(addCalled, 0, '目录已存在时不该再调 git worktree add');
  assert.ok(err, '应该抛错');
  assert.equal(err.code, 'DISPATCH_FAILED');
  assert.match(err.message, /不是有效 worktree/);
});

test('dispatch：中途失败要回滚本次已建的（不留半成品）', { timeout: 60000 }, (t) => {
  const fakeCwd = path.join(TMP, `hx-roll-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  const s = createRun(goodFlow(), REPO);
  let n = 0;

  const err = (() => {
    try {
      dispatchLanes(s, {
        cwd: fakeCwd,
        addWorktree: (cwd, lane) => {
          n += 1;
          if (n === 1) { fs.mkdirSync(path.join(cwd, lane.worktree), { recursive: true }); return { ok: true }; }
          return { ok: false, stderr: 'fatal: branch already exists' };
        },
      });
      return null;
    } catch (e) { return e; }
  })();
  assert.equal(err.code, 'DISPATCH_FAILED');
  assert.match(err.message, /已回滚/);
  assert.equal(fs.existsSync(path.join(fakeCwd, s.lanes[0].worktree)), false, '第一条车道的目录应被清掉');
});

test('state：进 dispatch 会真的调 dispatchLanes（接线，不是只有函数）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-adv-dispatch-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = { ...createRun(goodFlow(), REPO), stage: 'plan' };
  let called = 0;
  const next = advanceStage(s, 'dispatch', { path: runPath, cwd: REPO, addWorktree: () => { called += 1; return { ok: true }; } });
  assert.equal(next.stage, 'dispatch');
  assert.equal(called, 2, '两条车道各建一次');
});

/* ---------------------------------------------------------- 8.2 LaneResult：不采信自报 */

test('recordLaneResult：字段齐全 → 落盘，files 用 git 实测值', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = inDispatch();
  const saved = recordLaneResult(s, laneOk(), { path: runPath, laneChangedFiles: () => ['designs/x.md'] });
  assert.equal(saved.laneResults.length, 1);
  assert.deepEqual(saved.laneResults[0].files, ['designs/x.md']);
  assert.ok(saved.seq > s.seq, 'seq 必须自增（用于发现并发写）');
});

test('recordLaneResult：自报多一个文件 → SELF_REPORT_MISMATCH', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-fake-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const err = (() => {
    try {
      recordLaneResult(inDispatch(), laneOk({ files: ['designs/x.md', 'designs/fake.md'] }), { path: runPath, laneChangedFiles: () => ['designs/x.md'] });
      return null;
    } catch (e) { return e; }
  })();
  assert.equal(err.code, 'SELF_REPORT_MISMATCH');
  assert.match(err.message, /多报/);
});

test('recordLaneResult：漏报（实测有、自报无）同样拒', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-miss-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const err = (() => {
    try {
      recordLaneResult(inDispatch(), laneOk({ files: [] }), { path: runPath, laneChangedFiles: () => ['designs/x.md'] });
      return null;
    } catch (e) { return e; }
  })();
  assert.equal(err.code, 'SELF_REPORT_MISMATCH');
  assert.match(err.message, /漏报/);
});

test('recordLaneResult：文件名含换行不许被当成两个文件（评审 R1）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-nl-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const err = (() => {
    try {
      recordLaneResult(inDispatch(), laneOk({ files: ['a.md\nb.md'] }), { path: runPath, laneChangedFiles: () => ['a.md', 'b.md'] });
      return null;
    } catch (e) { return e; }
  })();
  assert.equal(err.code, 'SELF_REPORT_MISMATCH', 'join("\\n") 会把这个判成相等');
});

test('recordLaneResult：status=done 但测试非 0 退出 → 拒（评审 R1：只校 shape 时能撒谎）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-red-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  assert.throws(
    () => recordLaneResult(inDispatch(), laneOk({ tests: [{ cmd: 'node --test', exit: 1 }] }), { path: runPath, laneChangedFiles: () => ['designs/x.md'] }),
    (e) => e.code === 'BAD_LANE_RESULT' && /非 0 退出码/.test(e.message),
  );
});

test('recordLaneResult：只能在 dispatch 阶段记（评审 R1：init 也能落盘）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-stage-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  assert.throws(
    () => recordLaneResult(createRun(goodFlow(), REPO), laneOk(), { path: runPath, laneChangedFiles: () => ['designs/x.md'] }),
    (e) => e.code === 'BAD_STAGE_FOR_LANE_RESULT',
  );
});

test('recordLaneResult：未知 laneId / status 非法 / done+非 ok / 时间倒流 全部拒', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-bad-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = inDispatch();
  const ctx = { path: runPath, laneChangedFiles: () => ['designs/x.md'] };
  const cases = [
    laneOk({ laneId: 'nope' }),
    laneOk({ status: 'finished' }),
    laneOk({ reason: 'test_failed' }),
    laneOk({ status: 'failed', reason: 'ok' }),
    laneOk({ startedAt: '2026-10-31T02:00:00.000Z', endedAt: '2026-10-31T01:00:00.000Z' }),
    laneOk({ startedAt: '2026-10-31T01:00:00.000Z', endedAt: '2026-10-31T01:00:00.000Z' }),
    laneOk({ loops: { hunkRepeats: 0 } }),
  ];
  for (const c of cases) {
    assert.throws(() => recordLaneResult(s, c, ctx), (e) => e.code === 'BAD_LANE_RESULT', JSON.stringify(c));
  }
});

test('recordLaneResult：同签名重复记录 → 幂等（不重写、seq 不动）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-idem-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = inDispatch();
  const ctx = { path: runPath, laneChangedFiles: () => ['designs/x.md'] };
  const first = recordLaneResult(s, laneOk(), ctx);
  const second = recordLaneResult(readRun(runPath), laneOk(), ctx);
  assert.equal(first.seq, second.seq, '第二次不该再写文件');
  assert.equal(second.laneResults.length, 1);
});

test('recordLaneResult：同一车道改结果 → 覆盖（不重复计数）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-again-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const ctx = { path: runPath, laneChangedFiles: () => ['designs/x.md'] };
  recordLaneResult(inDispatch(), laneOk(), ctx);
  const second = recordLaneResult(readRun(runPath), laneOk({ status: 'failed', reason: 'test_failed' }), ctx);
  assert.equal(second.laneResults.length, 1);
  assert.equal(second.laneResults[0].status, 'failed');
});

test('recordLaneResult：注入 {error} 也走 GateError（评审 R1：曾 TypeError）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-err-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  assert.throws(
    () => recordLaneResult(inDispatch(), laneOk(), { path: runPath, laneChangedFiles: () => ({ error: 'worktree 不见了', files: [] }) }),
    (e) => e.code === 'LANE_WORKTREE_MISSING',
  );
});

/* ---------------------------------------------------------- 8.3 Review：五条自洽 */

const reviewOk = (over = {}) => ({
  packetSha: sha256('a'),
  verdict: 'pass',
  items: [{ item: '权衡成立性', state: '通过', evidence: '见 commands' }],
  round: 1,
  downgraded: false,
  ...over,
});

test('recordReview：pass 且逐项通过 → 落盘', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const saved = recordReview(createRun(goodFlow(), REPO), reviewOk(), { path: runPath });
  assert.equal(saved.review.verdict, 'pass');
  assert.equal(saved.review.round, 1);
});

test('recordReview：items 为空 + pass → 拒（评审 R1/R3：零逐项也能过）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-empty-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  assert.throws(
    () => recordReview(createRun(goodFlow(), REPO), reviewOk({ items: [] }), { path: runPath }),
    (e) => e.code === 'BAD_REVIEW' && /不能为空/.test(e.message),
  );
});

test('recordReview：pass 但某项是「无法验证/部分通过」→ 拒（白名单，不是黑名单）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-wl-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  for (const state of ['无法验证', '部分通过', 'skip', '未通过']) {
    assert.throws(
      () => recordReview(createRun(goodFlow(), REPO), reviewOk({ items: [{ item: '来源支撑性', state, evidence: 'x' }] }), { path: runPath }),
      (e) => e.code === 'BAD_REVIEW',
      state,
    );
  }
});

test('recordReview：项名重复 / 项名为空 → 拒', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-dup-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = createRun(goodFlow(), REPO);
  const dup = reviewOk({ items: [{ item: 'A', state: '通过', evidence: 'x' }, { item: 'A', state: '通过', evidence: 'x' }] });
  assert.throws(() => recordReview(s, dup, { path: runPath }), (e) => e.code === 'BAD_REVIEW' && /重复/.test(e.message));
  const blank = reviewOk({ items: [{ item: ' ', state: '通过', evidence: 'x' }] });
  assert.throws(() => recordReview(s, blank, { path: runPath }), (e) => e.code === 'BAD_REVIEW' && /不能为空/.test(e.message));
});

test('recordReview：round 超过 2 → 拒；倒退或同轮重记 → 拒（评审 R3：doubt 被旧 pass 覆盖）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-r-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = createRun(goodFlow(), REPO);
  assert.throws(() => recordReview(s, reviewOk({ round: 3 }), { path: runPath }), (e) => /超过上限/.test(e.message));

  const r2 = recordReview(s, reviewOk({ round: 2, verdict: 'doubt', items: [{ item: 'X', state: '存疑', evidence: 'y' }] }), { path: runPath });
  // 倒退：第 1 轮不能覆盖第 2 轮
  assert.throws(
    () => recordReview(r2, reviewOk({ round: 1 }), { path: runPath }),
    (e) => e.code === 'BAD_REVIEW' && /严格递增/.test(e.message),
  );
  // 同轮重记：第 2 轮 doubt 不能被第 2 轮 pass 原地翻案
  assert.throws(
    () => recordReview(r2, reviewOk({ round: 2 }), { path: runPath }),
    (e) => e.code === 'BAD_REVIEW' && /严格递增/.test(e.message),
  );
});

test('recordReview：评审包被换过 → PACKET_SHA_MISMATCH', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-sha-${process.pid}.json`);
  const packetPath = probe('review-packet');
  t.after(() => { rmQuiet(runPath); rmQuiet(packetPath); });
  fs.writeFileSync(packetPath, '- 产物：x\n', 'utf8');
  const s = createRun(goodFlow(), REPO);
  assert.throws(
    () => recordReview(s, reviewOk({ packetSha: sha256('b') }), { path: runPath, packetPath }),
    (e) => e.code === 'PACKET_SHA_MISMATCH',
  );
  const good = recordReview(s, reviewOk({ packetSha: sha256File(packetPath) }), { path: runPath, packetPath });
  assert.equal(good.review.packetSha, sha256File(packetPath));
});

test('recordReview：packetSha 非 64 位 hex / verdict 非法 / downgraded 非布尔 → 拒', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-bad-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = createRun(goodFlow(), REPO);
  for (const c of [reviewOk({ packetSha: 'abc123' }), reviewOk({ verdict: 'ok' }), reviewOk({ downgraded: 'no' })]) {
    assert.throws(() => recordReview(s, c, { path: runPath }), (e) => e.code === 'BAD_REVIEW', JSON.stringify(c));
  }
});

test('recordReview：降级一次 → counters.reviewsDowngraded +1', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-dg-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = createRun(goodFlow(), REPO);
  const a = recordReview(s, reviewOk({ downgraded: true }), { path: runPath });
  assert.equal(a.counters.reviewsDowngraded, 1);
  const b = recordReview(a, reviewOk({ downgraded: true, round: 2 }), { path: runPath });
  assert.equal(b.counters.reviewsDowngraded, 2);
});

/* ---------------------------------------------------------- 8.4 resume：比 origin/main，不比 HEAD */

test('resume：origin/main 未变 → 从原 stage 继续', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-resume-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  writeRun({ ...createRun(goodFlow(), REPO), stage: 'fanin' }, runPath);
  const r = resumeRun(runPath, { cwd: REPO });
  assert.equal(r.action, 'resume');
  assert.equal(r.state.stage, 'fanin');
});

test('resume：远端前进 → 归档 stale、回 plan、清 review、更新 baseSha', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-resume-move-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));

  // **不碰真实 ref**：CI 是 fetch-depth:1 的浅克隆，只有一个 commit，
  // 没法"造一个更旧的 origin/main"（浅克隆里只有一个 commit）。
  // 改用 `ctx.currentMain` 显式注入 —— 这也是 resumeRun 的公开入参。
  const s = createRun(goodFlow(), REPO);
  const older = sha40('f');
  assert.notEqual(older, s.baseSha);

  writeRun({
    ...s,
    stage: 'review',
    laneResults: [{ laneId: 'lane-doc', status: 'done', reason: 'ok', files: ['designs/x.md'], tests: [], loops: { hunkRepeats: 0, cmdRepeats: 0, retries: 0 }, startedAt: '2026-10-31T01:00:00.000Z', endedAt: '2026-10-31T01:01:00.000Z' }],
    review: { packetSha: sha256('a'), verdict: 'pass', items: [{ item: 'X', state: '通过', evidence: 'y' }], round: 1, downgraded: false },
    budget: { tokensUsed: 12345, wallClockMs: 60000 },
  }, runPath);

  const r = resumeRun(runPath, { cwd: REPO, currentMain: older });
  assert.equal(r.action, 'rebase_detected');
  assert.equal(r.archived, 1);
  assert.equal(r.state.stage, 'plan', '必须回到 plan 重来');
  assert.equal(r.state.laneResults.length, 0);
  assert.equal(r.state.review, null, '旧评审对应旧代码，必须清空');
  assert.equal(r.state.stale.length, 1);
  assert.equal(r.state.baseSha, older);
  assert.deepEqual(r.state.budget, { tokensUsed: 0, wallClockMs: 0 }, '旧 base 的预算不该带过来');
});

/* ---------------------------------------------------------- 8.5 CI 判据 */

test('ci_check：空数组 → NO_RUNS（没数据不许当绿）', () => {
  const r = evaluateCiRuns([]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems.map((p) => p.code), ['NO_RUNS']);
});

test('ci_check：全部预期检查全绿 → 通过', () => {
  assert.equal(evaluateCiRuns(greenRuns()).ok, true);
});

test('ci_check：有在跑的 → RUN_IN_PROGRESS', () => {
  const runs = greenRuns();
  runs[1] = { name: 'test', state: 'PENDING', bucket: 'pending' };
  const r = evaluateCiRuns(runs);
  assert.ok(r.problems.some((p) => p.code === 'RUN_IN_PROGRESS'), JSON.stringify(r.problems));
});

test('ci_check：QUEUED 算「在跑」而不是「失败」（评审 R1/R3：曾误报 NOT_SUCCESS）', () => {
  const runs = greenRuns();
  runs[1] = { name: 'test', state: 'QUEUED' };
  const r = evaluateCiRuns(runs);
  assert.ok(r.problems.some((p) => p.code === 'RUN_IN_PROGRESS'), JSON.stringify(r.problems));
  assert.ok(!r.problems.some((p) => p.code === 'NOT_SUCCESS'), '排队中不该被说成失败');
});

test('ci_check：SKIPPED 不算绿（对齐 delivery-flow.md「SKIPPED/NEUTRAL 一律不算绿」）', () => {
  const runs = greenRuns();
  // 按名字定位，不用固定下标：EXPECTED_CHECKS 增删一条就会把 runs[2] 指向别的检查
  runs[runs.findIndex((r) => r.name === CHECK_LAST)] = { name: CHECK_LAST, state: 'SKIPPED', bucket: 'skipping' };
  const r = evaluateCiRuns(runs);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.code === 'NOT_SUCCESS' && p.detail.includes(CHECK_LAST)), JSON.stringify(r.problems));
});

test('ci_check：调用方自报 bucket=pass 不算数（评审 R3：曾用它绕过 failure）', () => {
  const runs = [...greenRuns(), { name: 'gate', conclusion: 'failure', bucket: 'pass' }];
  const r = evaluateCiRuns(runs);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.code === 'NOT_SUCCESS' && /gate/.test(p.detail)), JSON.stringify(r.problems));
});

test('ci_check：有失败的 → NOT_SUCCESS', () => {
  const runs = greenRuns();
  runs[0] = { name: 'gate', state: 'FAILURE', bucket: 'fail' };
  assert.ok(evaluateCiRuns(runs).problems.some((p) => p.code === 'NOT_SUCCESS' && /gate/.test(p.detail)));
});

test('ci_check：缺预期检查 → MISSING_CHECK（少一条也不算绿）', () => {
  const runs = greenRuns().filter((x) => x.name !== CHECK_LAST);
  const r = evaluateCiRuns(runs);
  assert.ok(r.problems.some((p) => p.code === 'MISSING_CHECK' && p.detail.includes(CHECK_LAST)), JSON.stringify(r.problems));
});

test('ci_check：矩阵名（test (ubuntu-latest)）要能命中 test（评审 R1：精确匹配会永久误红）', () => {
  const runs = greenRuns().map((r) => (r.name === 'test' ? { name: 'test (ubuntu-latest)', state: 'SUCCESS' } : r));
  assert.equal(evaluateCiRuns(runs).ok, true, JSON.stringify(evaluateCiRuns(runs).problems));
});

test('ci_check：兼容 check-runs API 形状（大写 status/conclusion）', () => {
  const api = EXPECTED_CHECKS.map((name) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' }));
  assert.equal(evaluateCiRuns(api).ok, true, JSON.stringify(evaluateCiRuns(api).problems));
  const bad = [...api.slice(1), { name: 'gate', status: 'IN_PROGRESS', conclusion: null }];
  const r = evaluateCiRuns(bad);
  assert.ok(r.problems.some((p) => p.code === 'RUN_IN_PROGRESS'), JSON.stringify(r.problems));
});

test('fetchCiRuns：gh 输出非 JSON / 退出码非 0 / 缺 PR 号 → 报错不崩', { timeout: 60000 }, () => {
  const a = fetchCiRuns(9, { exec: () => ({ code: 0, stdout: 'not json', stderr: '' }) });
  assert.equal(a.runs, null);
  assert.match(a.error, /不是合法 JSON/);
  const b = fetchCiRuns(9, { exec: () => ({ code: 1, stdout: '', stderr: 'gh: not authenticated' }) });
  assert.match(b.error, /not authenticated/);
  assert.equal(fetchCiRuns(null, { exec: () => ({ code: 0, stdout: '[]', stderr: '' }) }).runs, null);
});

/* ---------------------------------------------------------- 8.6 退出条件与 pre-merge */

test('退出条件：dispatch → fanin 缺车道结果 → MISSING_LANE_RESULTS', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-exit-fanin-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = { ...createRun(goodFlow(), REPO), stage: 'dispatch' };
  assert.throws(() => advanceStage(s, 'fanin', { path: runPath }), (e) => e.code === 'MISSING_LANE_RESULTS');
});

test('退出条件：review → pr 但评审不是 pass → REVIEW_NOT_PASS', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-exit-pr-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = { ...createRun(goodFlow(), REPO), stage: 'review' };
  assert.throws(() => advanceStage(s, 'pr', { path: runPath }), (e) => e.code === 'REVIEW_NOT_PASS');
});

function laneResultsDone(state) {
  return state.lanes.map((l, i) => ({
    laneId: l.id,
    status: 'done',
    reason: 'ok',
    files: [],
    tests: [],
    loops: { hunkRepeats: 0, cmdRepeats: 0, retries: 0 },
    startedAt: `2026-10-31T01:0${i}:00.000Z`,
    endedAt: `2026-10-31T01:1${i}:00.000Z`,
  }));
}

function passedState() {
  const s = createRun(goodFlow(), REPO);
  return {
    ...s,
    stage: 'pr',
    laneResults: laneResultsDone(s),
    review: { packetSha: sha256('a'), verdict: 'pass', items: [{ item: '权衡成立性', state: '通过', evidence: 'ok' }], round: 1, downgraded: false },
  };
}

function preMergeCtx(over = {}) {
  return {
    cwd: REPO,
    fingerprintBefore: fingerprint(REPO),
    laneGuardRunner: emptyRunner,
    skipWorktreeCheck: true,   // 本组用例的 lanes 是虚构的，只验 pre-merge 的判据组合
    ciRuns: greenRuns(),
    ...over,
  };
}

test('pre-merge：评审 pass + 车道全 done + 指纹一致 + CI 全绿 → 通过', { timeout: 60000 }, () => {
  assert.doesNotThrow(() => assertHook('pre-merge', passedState(), preMergeCtx()));
});

test('pre-merge：缺 CI 数据 → 拒（"没看到红的"不等于"是绿的"）', { timeout: 60000 }, () => {
  assert.throws(() => assertHook('pre-merge', passedState(), preMergeCtx({ ciRuns: undefined })),
    (e) => e.code === 'PRE_MERGE' && /缺 CI 数据/.test(e.message));
});

test('pre-merge：CI 红 → 拒，并指出是哪条', { timeout: 60000 }, () => {
  const runs = greenRuns();
  runs[runs.findIndex((r) => r.name === CHECK_LAST)] = { name: CHECK_LAST, state: 'FAILURE', bucket: 'fail' };
  assert.throws(() => assertHook('pre-merge', passedState(), preMergeCtx({ ciRuns: runs })),
    (e) => e.code === 'PRE_MERGE' && e.message.includes(CHECK_LAST));
});

test('pre-merge：给 pr 号时自动取 CI；取数失败要报错不是放行', { timeout: 60000 }, () => {
  const ok = preMergeCtx({ ciRuns: undefined, pr: 119, ghExec: () => ({ code: 0, stdout: JSON.stringify(greenRuns()), stderr: '' }) });
  assert.doesNotThrow(() => assertHook('pre-merge', passedState(), ok));
  const bad = preMergeCtx({ ciRuns: undefined, pr: 119, ghExec: () => ({ code: 1, stdout: '', stderr: 'gh: rate limit' }) });
  assert.throws(() => assertHook('pre-merge', passedState(), bad), (e) => /取 CI 失败/.test(e.message));
});

test('pre-merge：评审项不是"通过" → 拒（评审 R3：黑名单漏掉"无法验证"）', { timeout: 60000 }, () => {
  const s = passedState();
  s.review.items = [{ item: '来源支撑性', state: '无法验证', evidence: '没查到原论文' }];
  assert.throws(() => assertHook('pre-merge', s, preMergeCtx()), (e) => e.code === 'PRE_MERGE' && /不是「通过」/.test(e.message));
});

test('pre-merge：缺一条车道结果 → 拒（评审 R3：零车道结果也能 merge）', { timeout: 60000 }, () => {
  const s = passedState();
  s.laneResults = s.laneResults.slice(0, 1);
  assert.throws(() => assertHook('pre-merge', s, preMergeCtx()), (e) => e.code === 'PRE_MERGE' && /缺 1 条车道结果/.test(e.message));
});

test('pre-merge：某车道 failed → 拒', { timeout: 60000 }, () => {
  const s = passedState();
  s.laneResults = s.laneResults.map((r, i) => (i === 0 ? { ...r, status: 'failed', reason: 'test_failed' } : r));
  assert.throws(() => assertHook('pre-merge', s, preMergeCtx()), (e) => e.code === 'PRE_MERGE' && /没跑成/.test(e.message));
});

test('pre-merge：PR 正文缺 Closes #issue → 拒（给了 prBody 才校验）', { timeout: 60000 }, () => {
  assert.throws(() => assertHook('pre-merge', passedState(), preMergeCtx({ prBody: 'Refs #1' })),
    (e) => e.code === 'PRE_MERGE' && /Closes #42/.test(e.message));
  assert.doesNotThrow(() => assertHook('pre-merge', passedState(), preMergeCtx({ prBody: 'Closes #42' })));
});

/* ---------------------------------------------------------- 8.7 journal：写后自校验 */

test('journal：写当天节成功 → 文件里真的有今天', { timeout: 90000, skip: hasPython ? false : '本机没有 python，跳过写入路径' }, (t) => {
  const j = path.join(TMP, `hx-journey-${process.pid}.md`);
  t.after(() => rmQuiet(j));
  const r = journal(['--title', '测试主线', '--done', '做了一件事'], { cwd: REPO, journey: path.relative(REPO, j) });
  assert.equal(r.code, 0, r.stderr);
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.match(fs.readFileSync(j, 'utf8'), new RegExp(`^### ${day} · `, 'm'));
});

test('journal：写了**别的日期**（--date）→ 写后校验必须报错（"今天没记"是常见漏步骤）', { timeout: 90000, skip: hasPython ? false : '本机没有 python，跳过写入路径' }, (t) => {
  const j = path.join(TMP, `hx-journey-past-${process.pid}.md`);
  t.after(() => rmQuiet(j));
  const r = journal(['--date', '2026-10-01', '--title', '补记', '--done', '补了一件事'], { cwd: REPO, journey: path.relative(REPO, j) });
  assert.equal(r.code, 1, `期望 1（今天没节），实际 ${r.code}：${r.stderr}`);
  assert.match(r.stderr, /没有 \d{4}-\d{2}-\d{2} 的节/);
});

/* ---------------------------------------------------------- 8.8 第二轮复核补的洞 */

test('post-merge：空 mainRuns → 拒（不能假定 main 绿）', { timeout: 60000 }, () => {
  assert.throws(() => assertHook('post-merge', passedState(), { cwd: REPO }), (e) => e.code === 'POST_MERGE' && /没有 main push run/.test(e.message));
});

test('post-merge：neutral 不算绿 → 拒', { timeout: 60000 }, () => {
  const runs = [{ name: 'gate', conclusion: 'neutral' }, { name: 'test', conclusion: 'success' }];
  assert.throws(() => assertHook('post-merge', passedState(), { cwd: REPO, mainRuns: runs }), (e) => e.code === 'POST_MERGE' && /gate/.test(e.message));
});

test('post-merge：大写 SUCCESS 要能过（评审 R3：曾误红）', { timeout: 60000 }, () => {
  const runs = [{ name: 'gate', conclusion: 'SUCCESS' }, { name: 'test', conclusion: 'success' }];
  assert.doesNotThrow(() => assertHook('post-merge', passedState(), { cwd: REPO, mainRuns: runs }));
});

test('post-merge：缺 conclusion → 拒', { timeout: 60000 }, () => {
  assert.throws(() => assertHook('post-merge', passedState(), { cwd: REPO, mainRuns: [{ name: 'gate' }] }), (e) => e.code === 'POST_MERGE');
});

test('recordLaneResult：生产路径（不注入）遇到半残目录 → LANE_WORKTREE_MISSING（评审 R1/R3）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-prod-${process.pid}.json`);
  const fake = path.join(REPO, '.worktrees', `hx-fake-${process.pid}`);
  t.after(() => { rmQuiet(runPath); rmQuiet(fake); });
  fs.mkdirSync(fake, { recursive: true });

  const s = inDispatch({ lanes: [{ ...createRun(goodFlow(), REPO).lanes[0], worktree: path.relative(REPO, fake) }] });
  assert.throws(
    () => recordLaneResult(s, laneOk({ files: [] }), { path: runPath, cwd: REPO }),
    (e) => e.code === 'LANE_WORKTREE_MISSING' && /不是有效 worktree/.test(e.message),
  );
});

test('recordLaneResult：files 有重复项 → 拒（评审 R1）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-dup-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  assert.throws(
    () => recordLaneResult(inDispatch(), laneOk({ files: ['designs/x.md', 'designs/x.md'] }), { path: runPath, laneChangedFiles: () => ['designs/x.md'] }),
    (e) => e.code === 'BAD_LANE_RESULT' && /不能有重复项/.test(e.message),
  );
});

test('recordReview：evidence 为空串 → 拒（评审 R3：零证据也能"逐项通过"）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-review-ev-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  assert.throws(
    () => recordReview(createRun(goodFlow(), REPO), reviewOk({ items: [{ item: '产物一致性', state: '通过', evidence: '   ' }] }), { path: runPath }),
    (e) => e.code === 'BAD_REVIEW' && /evidence 为空/.test(e.message),
  );
});

test('pre-merge：ciRuns=[] 且给了 pr → 回退取数（评审 R1：空数组被当"已有数据"）', { timeout: 60000 }, () => {
  let fetched = 0;
  const ctx = preMergeCtx({
    ciRuns: [],
    pr: 119,
    ghExec: () => { fetched += 1; return { code: 0, stdout: JSON.stringify(greenRuns()), stderr: '' }; },
  });
  assert.doesNotThrow(() => assertHook('pre-merge', passedState(), ctx));
  assert.equal(fetched, 1, '空数组应触发一次取数');
});

test('lane_guard：isRealWorktree 认真正 worktree、不认普通目录', { timeout: 120000 }, (t) => {
  const suffix = `${process.pid}-${Date.now()}`;
  const branch = `hx-iw-${suffix}`;
  const wt = path.join(TMP, `hx-iw-${suffix}`);
  const plain = path.join(TMP, `hx-plain-${suffix}`);
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(plain, { recursive: true });
  gitIn(REPO, ['worktree', 'add', '-b', branch, wt, 'HEAD']);
  t.after(() => {
    rmQuiet(plain);
    try { gitIn(REPO, ['worktree', 'remove', '--force', wt]); } catch { rmQuiet(wt); }
    try { gitIn(REPO, ['branch', '-D', branch]); } catch { /* 已删 */ }
  });

  assert.equal(isRealWorktree(REPO, wt), true, '真正的 worktree 应被认');
  assert.equal(isRealWorktree(REPO, path.relative(REPO, plain)), false, '普通目录不该被认');
});

/* ---------------------------------------------------------- 8.9 第三轮复核补的洞 */

test('pre-merge：手写 run.json（绕过 recordReview）也必须被复算拦下', { timeout: 60000 }, () => {
  // 评审 R3 实测：只校验写入侧 = 只防君子；run.json 是本地文件
  const s = passedState();
  s.review.items = [{ item: '产物一致性', state: '通过', evidence: '' }];
  assert.throws(() => assertHook('pre-merge', s, preMergeCtx()), (e) => e.code === 'PRE_MERGE' && /evidence 有空值/.test(e.message));

  const s2 = passedState();
  s2.review.items = [];
  assert.throws(() => assertHook('pre-merge', s2, preMergeCtx()), (e) => e.code === 'PRE_MERGE' && /items 为空/.test(e.message));

  const s3 = passedState();
  s3.review.round = 9;
  assert.throws(() => assertHook('pre-merge', s3, preMergeCtx()), (e) => e.code === 'PRE_MERGE' && /round 非法/.test(e.message));
});

test('lane_guard：目录存在但不是 worktree → 默认必须报错（评审 R3：注入 runner 曾关掉这层）', { timeout: 60000 }, (t) => {
  const fake = path.join(REPO, '.worktrees', `hx-lg-${process.pid}`);
  t.after(() => rmQuiet(fake));
  fs.mkdirSync(fake, { recursive: true });

  const state = { baseSha: gitIn(REPO, ['rev-parse', 'HEAD']), lanes: [{ id: 'a', worktree: path.relative(REPO, fake), globs: ['docs/**'] }] };
  const strict = laneGuard(state, REPO);
  assert.equal(strict.ok, false);
  assert.ok(strict.errors.some((e) => /不是有效 worktree/.test(e)), JSON.stringify(strict));

  // 显式 skipWorktreeCheck 才允许跳过（测试注入用）
  const loose = laneGuard(state, REPO, { runner: () => [], skipWorktreeCheck: true });
  assert.equal(loose.ok, true, JSON.stringify(loose));
});

test('recordLaneResult：loops 出现负数 / NaN → 拒（评审 R3：装饰字段也该有下界）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-lane-loops-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  for (const loops of [{ hunkRepeats: -9, cmdRepeats: 0, retries: 0 }, { hunkRepeats: NaN, cmdRepeats: 0, retries: 0 }, { hunkRepeats: 1.5, cmdRepeats: 0, retries: 0 }]) {
    assert.throws(
      () => recordLaneResult(inDispatch(), laneOk({ loops }), { path: runPath, laneChangedFiles: () => ['designs/x.md'] }),
      (e) => e.code === 'BAD_LANE_RESULT' && /≥0 的整数/.test(e.message),
      JSON.stringify(loops),
    );
  }
});

test('resume：currentMain 不是合法 sha → BAD_BASE_SHA（新加的入口校验也要有反例）', { timeout: 60000 }, (t) => {
  const runPath = path.join(TMP, `hx-resume-bad-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  writeRun(createRun(goodFlow(), REPO), runPath);
  assert.throws(() => resumeRun(runPath, { cwd: REPO, currentMain: 'HEAD' }), (e) => e.code === 'BAD_BASE_SHA');
});

/* ==================================================== 6. 边界回归（D1–D4） */

/** code 模板的合法评审包（与 goodPacket 同构，只换标准区） */
function goodPacketCode() {
  const facts = [
    `- 产物：designs/x.md @ ${sha40('b')}`,
    '- 范围：designs/x.md, AGENTS.md',
    '- 验收：designs/x.md#1',
    '- 坐标：`designs/x.md:12`',
    '- 命令：`node --test scripts/harness/harness.test.cjs`',
  ];
  return [...facts, '', STANDARDS_TEMPLATES.code, ''].join('\n');
}

test('D1：车道分支名必须过闸门正则（旧实现写死 lane/<id>，pre-commit 必拦）', () => {
  const s = createRun(goodFlow(), REPO);
  for (const lane of s.lanes) {
    assert.ok(BRANCH_PATTERNS[0].re.test(lane.branch), `不合闸门规范：${lane.branch}`);
    assert.ok(!lane.branch.startsWith('lane/'), '旧命名 lane/<id> 已被闸门判死，不许回退');
  }
  assert.equal(s.lanes[0].branch, 'feat/115-demo-lane-doc', '形状应为 <type>/<issue>-<slug>-<laneId>');
});

test('D1：slug / laneId 含非法字符时 sanitize 成合规名，不抛错（可读性优先，不做随机化）', () => {
  const s = createRun(goodFlow({
    slug: 'Docs Prompt',
    lanes: [{ id: 'Lane/A', globs: ['docs/**'], task: 't', accept: ['x:1'] }],
  }), REPO);
  assert.equal(s.lanes[0].branch, 'feat/115-docs-prompt-lane-a');
  assert.ok(isValidBranch(s.lanes[0].branch));
});

test('D1：branchType 可指定，非法值直接炸（不猜成 feat）', () => {
  assert.equal(createRun(goodFlow({ branchType: 'docs' }), REPO).lanes[0].branch, 'docs/115-demo-lane-doc');
  assert.throws(() => createRun(goodFlow({ branchType: 'nope' }), REPO), (e) => e.code === 'BAD_BRANCH_TYPE');
});

test('D1：sanitize 结果必须过 git check-ref-format（.. / @{ / .lock 正则允许但 git 拒收）', () => {
  // 评审实测：只喂 laneId 会漏掉 suffix 路径，且 `a.lock.` 会派生出一个正则合规、git 拒收的 ref
  const cases = [];
  for (const raw of ['a..b', 'x@{1}', 'weird.lock', '--leading', '中文/斜杠', 'a.lock.', '.lock', 'lock.']) {
    cases.push({ slug: 's', laneId: raw });
  }
  for (const suffix of ['x.lock.', 'a.lock ', '..lock', '.']) {
    cases.push({ slug: 's', laneId: 'a', suffix });
  }
  for (const c of cases) {
    const br = deriveBranch({ type: 'chore', issue: 1, ...c });
    const r = spawnSync('git', ['check-ref-format', '--branch', br], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${JSON.stringify(c)} → ${br} 被 git 拒收：${r.stderr || ''}`);
    assert.ok(isValidBranch(br), `${br} 不合闸门规范`);
  }
});

test('D1 守卫：分支正则只有一份（闸门本地定义必须已被移除）', () => {
  const gate = fs.readFileSync(path.join(REPO, 'scripts/git_gate_check.cjs'), 'utf8');
  const st = fs.readFileSync(path.join(REPO, 'scripts/harness/state.cjs'), 'utf8');
  assert.match(gate, /require\(['"]\.\/lib\/branch_rules\.cjs['"]\)/);
  // 用 \s* 而不是精确空格：`const BRANCH_PATTERNS=[` 这种写法一样是"又抄了一份"
  assert.ok(!/BRANCH_PATTERNS\s*=\s*\[/.test(gate), '闸门里又写回本地正则了——两份必然漂移');
  assert.match(st, /require\(['"]\.\.\/lib\/branch_rules\.cjs['"]\)/);
  assert.ok(!/branch:\s*`lane\//.test(st), '车道分支名又写死 lane/ 了');
});

test('D2：pre-review 按 run.json 的 packetTemplate 校验（code 包 + design 模板 → 拒）', (t) => {
  const p = path.join(TMP, `hx-pkt-code-${process.pid}.md`);
  t.after(() => rmQuiet(p));
  fs.writeFileSync(p, goodPacketCode(), 'utf8');
  const base = createRun(goodFlow({ packetTemplate: 'code' }), REPO);
  const ctx = { packetPath: p, fingerprintBefore: { files: [] }, skipWorktreeCheck: true, laneGuardRunner: () => [], cwd: REPO };

  // code 包 + code 模板 → 通过（旧实现在这里必红：硬编码 design）
  assert.doesNotThrow(() => assertHook('pre-review', base, ctx), 'code 模板的包过不了 pre-review = D2 未修');
  // 同一个 code 包换回 design 模板 → 必须拒（证明读的是 run.json，不是常量）
  assert.throws(() => assertHook('pre-review', { ...base, packetTemplate: 'design' }, ctx), (e) => e.code === 'PRE_REVIEW');
  // 非法模板值 → 明确报错，不静默回落 design
  assert.throws(() => assertHook('pre-review', { ...base, packetTemplate: 'nope' }, ctx), (e) => e.code === 'BAD_PACKET_TEMPLATE');
});

test('D2：createRun 默认 design、非法值炸；覆盖值必须落盘（否则 pre-merge 无法复算）', (t) => {
  assert.equal(createRun(goodFlow(), REPO).packetTemplate, 'design');
  assert.throws(() => createRun(goodFlow({ packetTemplate: 'nope' }), REPO), (e) => e.code === 'BAD_PACKET_TEMPLATE');

  const runPath = path.join(TMP, `hx-pkt-tpl-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = createRun(goodFlow(), REPO);
  assert.throws(() => advanceStage(s, 'plan', { path: runPath, packetTemplate: 'nope' }), (e) => e.code === 'BAD_PACKET_TEMPLATE');
  advanceStage(s, 'plan', { path: runPath, packetTemplate: 'code' });
  assert.equal(readRun(runPath).packetTemplate, 'code', '覆盖值没落盘 = pre-merge 复算会读回 design');
});

test('D3：laneGuard 从 run.json 读 foreignGlobs（声明后不阻断，未命中的仍拦）', () => {
  const state = {
    baseSha: 'a'.repeat(40),
    foreignGlobs: ['specs/003-ui/**'],
    lanes: [{ id: 'a', worktree: '.worktrees/x/lanes/a', globs: ['docs/**'] }],
  };
  const runner = (cwd, args) => {
    if (cwd === '.worktrees/x/lanes/a') return []; // 车道本身干净
    if (String(args).startsWith('ls-files --others')) return ['specs/003-ui/spec.md', 'pm-note.md'];
    return [];
  };
  const r = laneGuard(state, REPO, { runner, skipWorktreeCheck: true });
  assert.equal(r.ok, false, '还有一个无主文件，不能被 foreign 一起放过');
  assert.deepEqual(r.foreign.map((f) => f.file), ['specs/003-ui/spec.md']);
  assert.deepEqual(r.orphan, ['pm-note.md']);
});

test('D4：pre-dispatch 远端复核——默认只警告，--remote-check=on 才阻断', () => {
  const s = { ...createRun(goodFlow(), REPO) };
  // 一致 → 静默通过
  const same = assertHook('pre-dispatch', s, { cwd: REPO, remoteMain: () => ({ sha: s.baseSha }) });
  assert.equal((same && same.warnings ? same.warnings : []).length, 0);

  // 不一致 → **默认只警告**：baseSha 是开刀快照，长命 PR 天然落后（CI 实测红过一次，判据已改）
  const warn = assertHook('pre-dispatch', s, { cwd: REPO, remoteMain: () => ({ sha: 'f'.repeat(40) }) });
  assert.equal(warn.warnings.length, 1);
  assert.match(warn.warnings[0], /不一致/);
  assert.match(warn.warnings[0], /--remote-check=on/);

  // 显式 on → 必须阻断
  assert.throws(
    () => assertHook('pre-dispatch', s, { cwd: REPO, remoteCheck: 'on', remoteMain: () => ({ sha: 'f'.repeat(40) }) }),
    (e) => e.code === 'BASE_STALE',
  );

  // 远端不可达 → 不阻断，但必须留下痕迹
  const degraded = assertHook('pre-dispatch', s, { cwd: REPO, remoteMain: () => ({ error: 'offline' }) });
  assert.equal(degraded.warnings.length, 1);
  assert.match(degraded.warnings[0], /远端复核跳过/);

  // 显式跳过 → 也要有痕迹
  const off = assertHook('pre-dispatch', s, { cwd: REPO, remoteCheck: 'off' });
  assert.match(off.warnings[0], /remote-check=off/);
});

/* ------------------------------- 6b. 边界回归 */

test('D1：worktree 路径与分支同源（否则分支叫 docs-prompt、目录叫 "Docs Prompt"）', () => {
  const s = createRun(goodFlow({
    slug: 'Docs Prompt',
    lanes: [{ id: 'Lane/A', globs: ['docs/**'], task: 't', accept: ['x:1'] }],
  }), REPO);
  assert.equal(s.lanes[0].worktree, '.worktrees/115-docs-prompt/lanes/lane-a');
  assert.equal(s.lanes[0].branch, 'feat/115-docs-prompt-lane-a');
});

test('D3 护栏：一条 `**` 不能把整个工作区放行（评审实测可被滥用）', () => {
  for (const bad of ['**', '*', '**/*', '/', '*/*']) {
    const r = laneGuard({
      baseSha: 'a'.repeat(40),
      foreignGlobs: [bad],
      lanes: [{ id: 'a', worktree: '.worktrees/x/lanes/a', globs: ['docs/**'] }],
    }, REPO, { runner: () => [], skipWorktreeCheck: true });
    assert.equal(r.ok, false, `${bad} 不该被接受为 foreignGlobs`);
    assert.ok(r.errors.some((e) => /foreignGlobs 过宽/.test(e)), JSON.stringify(r.errors));
  }
  // 正常的路径前缀照常工作
  const okRes = laneGuard({
    baseSha: 'a'.repeat(40),
    foreignGlobs: ['specs/003-ui/**'],
    lanes: [{ id: 'a', worktree: '.worktrees/x/lanes/a', globs: ['docs/**'] }],
  }, REPO, {
    skipWorktreeCheck: true,
    runner: (cwd, args) => (String(args).startsWith('ls-files --others') && !cwd.includes('/lanes/') ? ['specs/003-ui/spec.md'] : []),
  });
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.deepEqual(okRes.foreign.map((f) => f.file), ['specs/003-ui/spec.md']);
});

test('D3 可见性：门禁路径（pre-review）必须把 foreign 放进 warnings，不能只在 CLI 打印', (t) => {
  const pkt = path.join(TMP, `hx-pkt-foreign-${process.pid}.md`);
  t.after(() => rmQuiet(pkt));
  fs.writeFileSync(pkt, goodPacket(), 'utf8');
  const s = createRun(goodFlow({ foreignGlobs: ['specs/003-ui/**'] }), REPO);
  const r = assertHook('pre-review', s, {
    packetPath: pkt,
    fingerprintBefore: { files: [] },
    skipWorktreeCheck: true,
    cwd: REPO,
    // 注意：goodFlow 有**两条**车道，判"车道内"不能用 lanes[0]，否则第二条车道的 ls-files 会被当成父工作区
    laneGuardRunner: (cwd, args) => (String(args).startsWith('ls-files --others') && !cwd.includes('/lanes/') ? ['specs/003-ui/spec.md'] : []),
  });
  assert.deepEqual(r.warnings, ['[foreign] specs/003-ui/spec.md（已声明属于别的刀，未阻断）']);
});

test('D2 阶段锁定：评审之后不许改模板（评审实测能写盘）', (t) => {
  const runPath = path.join(TMP, `hx-tpl-lock-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = { ...createRun(goodFlow(), REPO), stage: 'review' };
  assert.throws(() => advanceStage(s, 'pr', { path: runPath, packetTemplate: 'code' }), (e) => e.code === 'TEMPLATE_LOCKED');
});

test('D2 复算：评审记录的模板与 run.json 当前模板不一致 → pre-merge 必须拦', () => {
  const shape = reviewShapeProblems({
    packetSha: 'a'.repeat(64),
    packetTemplate: 'code',
    verdict: 'pass',
    items: [{ item: 'x', state: '通过', evidence: 'y' }],
    round: 1,
    downgraded: false,
  }, { packetTemplate: 'design' });
  assert.ok(shape.some((p) => /模板/.test(p)), JSON.stringify(shape));
});

test('D2 留痕：recordReview 必须记下当时用的模板', (t) => {
  const runPath = path.join(TMP, `hx-rv-tpl-${process.pid}.json`);
  t.after(() => rmQuiet(runPath));
  const s = createRun(goodFlow({ packetTemplate: 'code' }), REPO);
  const saved = recordReview(s, reviewOk(), { path: runPath });
  assert.equal(saved.review.packetTemplate, 'code');
});

/* ----------------------------- 6c. 复审（第 2 轮）抓出的问题回归 */

test('D3 护栏（第 2 轮）：`./**` 不能绕过——先按 matchGlob 口径归一化再判首段', () => {
  // 归一化后 `./**` 就是 `**`；按原始字符串判首段会让它冒充「首段是 . 的合法目录」
  for (const bad of ['**', '*', '**/*', '/', '*/*', './**', '../**', '\\**', './*']) {
    const r = laneGuard({
      baseSha: 'a'.repeat(40),
      foreignGlobs: [bad],
      lanes: [{ id: 'a', worktree: '.worktrees/x/lanes/a', globs: ['docs/**'] }],
    }, REPO, { runner: () => [], skipWorktreeCheck: true });
    assert.equal(r.ok, false, `${bad} 不该被接受为 foreignGlobs`);
  }
  // `./specs/**` 归一化后是 `specs/**`，属于合法写法，不该误伤
  const okRes = laneGuard({
    baseSha: 'a'.repeat(40),
    foreignGlobs: ['./specs/**'],
    lanes: [{ id: 'a', worktree: '.worktrees/x/lanes/a', globs: ['docs/**'] }],
  }, REPO, { runner: () => [], skipWorktreeCheck: true });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));
});

test('D1（第 2 轮）：`_` 开头的 slug / laneId 必须生成合法名（不是抛错）', () => {
  const s = createRun(goodFlow({
    slug: '_scratch',
    lanes: [{ id: '_lane', globs: ['docs/**'], task: 't', accept: ['x:1'] }],
  }), REPO);
  assert.equal(s.lanes[0].branch, 'feat/115-l_scratch-l_lane');
  assert.ok(isValidBranch(s.lanes[0].branch));
});

/* ------------------------------------- 7. 命名空间与撞名（不同 issue 同 slug） */

test('命名空间：不同 issue + 同 slug + 同 laneId → 分支与目录都不相同', () => {
  const a = createRun(goodFlow({ issue: 126, slug: 'drill' }), REPO);
  const b = createRun(goodFlow({ issue: 127, slug: 'drill' }), REPO);
  assert.equal(a.lanes[0].branch, 'feat/126-drill-lane-doc');
  assert.equal(b.lanes[0].branch, 'feat/127-drill-lane-doc');
  assert.notEqual(a.lanes[0].branch, b.lanes[0].branch);
  assert.notEqual(a.lanes[0].worktree, b.lanes[0].worktree);
  assert.equal(a.lanes[0].worktree, '.worktrees/126-drill/lanes/lane-doc');
  assert.equal(b.lanes[0].worktree, '.worktrees/127-drill/lanes/lane-doc');
});

test('命名空间：同 issue 重跑 → 派生字段逐字相同（幂等键必须稳定）', () => {
  const a = createRun(goodFlow({ issue: 126, slug: 'drill' }), REPO);
  const b = createRun(goodFlow({ issue: 126, slug: 'drill' }), REPO);
  const pick = (s) => s.lanes.map((l) => `${l.id}|${l.worktree}|${l.branch}`);
  assert.deepEqual(pick(a), pick(b));
});

test('命名空间 负向：旧命名仍然被闸门正则判死；无 issue 的调用被**生成器**拒绝', () => {
  // 闸门的职责是「格式合规」：`lane/*` 不在白名单 → 判死
  for (const bad of ['lane/lane-experts', 'lane/lane-research']) {
    assert.equal(isValidBranch(bad), false, `${bad} 不该被接受`);
  }
  assert.ok(isValidBranch('feat/126-drill-lane-experts'));
  // `feat/demo-lane-doc` 是**格式合规但无 run 身份**——闸门不该拦它（越权），生成器必须拦
  assert.equal(isValidBranch('feat/demo-lane-doc'), true);
  assert.throws(
    () => deriveBranch({ type: 'feat', slug: 'demo', laneId: 'lane-doc' }),
    /issue 必须是正整数/,
  );
});

test('命名空间：issue 非法 → BAD_ISSUE（含 `Number()` 会放行的类型穿透）', () => {
  // `Number(true)=1` / `Number('0x1f')=31` / `Number([126])=126` —— 不拦就会静默落进别人的 issue 命名空间
  for (const bad of [undefined, null, 0, -1, 1.5, 'abc', true, false, '0x1f', [126], {}, '', '0126', ' 1 2 6 ', NaN, Infinity]) {
    assert.throws(() => createRun(goodFlow({ issue: bad }), REPO), (e) => e.code === 'BAD_ISSUE', JSON.stringify(bad));
  }
  // 纯十进制数字字符串是**允许**的（语义明确）；落盘必须是 number
  const ok = createRun(goodFlow({ issue: '126' }), REPO);
  assert.equal(ok.issue, 126);
  assert.equal(ok.lanes[0].branch, 'feat/126-demo-lane-doc');
});

test('撞名第 3 层：目录是有效 worktree 但分支不符 → COLLISION（不是幂等跳过）', (t) => {
  const s = createRun(goodFlow(), REPO);
  const fakeCwd = path.join(TMP, `hx-collide-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  for (const lane of s.lanes) fs.mkdirSync(path.join(fakeCwd, lane.worktree), { recursive: true });
  assert.throws(
    () => dispatchLanes(s, {
      cwd: fakeCwd,
      verifyWorktree: () => true,
      worktreeBranch: () => 'feat/999-other-run-lane-doc', // 别人的分支
      isDescendant: () => true,
      addWorktree: () => ({ ok: true }),
    }),
    (e) => e.code === 'LANE_NAME_COLLISION' && /已被别的 run 占用/.test(e.message),
  );
});

test('撞名第 3 层：分支对但 HEAD 不在 baseSha 之上 → COLLISION', (t) => {
  const s = createRun(goodFlow(), REPO);
  const fakeCwd = path.join(TMP, `hx-collide2-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  for (const lane of s.lanes) fs.mkdirSync(path.join(fakeCwd, lane.worktree), { recursive: true });
  assert.throws(
    () => dispatchLanes(s, {
      cwd: fakeCwd,
      verifyWorktree: () => true,
      worktreeBranch: (rel) => s.lanes.find((l) => l.worktree === rel).branch,
      isDescendant: () => false,
      addWorktree: () => ({ ok: true }),
    }),
    (e) => e.code === 'LANE_NAME_COLLISION' && /不在 baseSha/.test(e.message),
  );
});

test('撞名第 3 层：分支已存在但目录不在 → COLLISION', (t) => {
  const s = createRun(goodFlow(), REPO);
  const fakeCwd = path.join(TMP, `hx-collide3-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  assert.throws(
    () => dispatchLanes(s, { cwd: fakeCwd, branchExists: () => true, addWorktree: () => ({ ok: true }) }),
    (e) => e.code === 'LANE_NAME_COLLISION' && /已存在于本地但目录不在/.test(e.message),
  );
});

test('命名空间：branchSuffix 必须同时进分支名与目录（否则「同 issue 并存两条车道」是假的）', () => {
  const a = createRun(goodFlow({ issue: 126, slug: 'drill', branchSuffix: 'r2' }), REPO);
  const b = createRun(goodFlow({ issue: 126, slug: 'drill' }), REPO);
  assert.equal(a.lanes[0].branch, 'feat/126-drill-r2-lane-doc');
  assert.equal(a.lanes[0].worktree, '.worktrees/126-drill-r2/lanes/lane-doc');
  assert.equal(b.lanes[0].worktree, '.worktrees/126-drill/lanes/lane-doc');
  assert.notEqual(a.lanes[0].worktree, b.lanes[0].worktree, 'suffix 不进目录时第二次 dispatch 必撞');
});

test('真实接线：worktreeBranch / isDescendantOf 的**默认实现**在真实 git 上取值正确', () => {
  // 评审指出：此前所有 dispatch 用例都注入 runner，这两个函数的默认分支从没在真 git 上跑过
  const expected = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
  assert.equal(worktreeBranch(REPO, '.'), expected);
  // 自反：自己是自己的祖先（任何环境都成立，不依赖 origin/main 的语义）
  assert.equal(isDescendantOf(REPO, '.', 'HEAD'), true);
  // 不存在的对象：merge-base 必失败 → false（证明不是恒真）
  assert.equal(isDescendantOf(REPO, '.', '0'.repeat(40)), false);
});

test('撞名：远程已有同名分支 → COLLISION 且提示远程（本地新建会分叉）', (t) => {
  const s = createRun(goodFlow(), REPO);
  const fakeCwd = path.join(TMP, `hx-collide4-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  assert.throws(
    () => dispatchLanes(s, { cwd: fakeCwd, branchExists: () => 'remote', addWorktree: () => ({ ok: true }) }),
    (e) => e.code === 'LANE_NAME_COLLISION' && /远程/.test(e.message),
  );
});

test('撞名：detached HEAD 的措辞不能显示成「实际分支 HEAD」', (t) => {
  const s = createRun(goodFlow(), REPO);
  const fakeCwd = path.join(TMP, `hx-collide5-${process.pid}`);
  t.after(() => rmQuiet(fakeCwd));
  for (const lane of s.lanes) fs.mkdirSync(path.join(fakeCwd, lane.worktree), { recursive: true });
  assert.throws(
    () => dispatchLanes(s, {
      cwd: fakeCwd,
      verifyWorktree: () => true,
      worktreeBranch: () => 'HEAD',
      isDescendant: () => true,
      addWorktree: () => ({ ok: true }),
    }),
    (e) => /detached HEAD/.test(e.message),
  );
});
