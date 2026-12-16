#!/usr/bin/env node
/**
 * harness/packet_check —— 评审包白名单校验（闸门 3）
 *
 * 目标：让"零上下文评审"真的零上下文——作者侧摘要、结论、"我已经修好了"进不来。
 *
 * 结构（三段，顺序固定）：
 *   ① 事实区：**只允许 5 类行**（产物/范围/验收/坐标/命令）+ 原文引用块 + 空行
 *   ② 标准区 + ③ 输出区：必须**逐字等于**登记模板（归一化空白后比对）
 *
 * 四道必须同时成立的硬规则（都是评审实测出来的洞）：
 *   - **事实区不许出现围栏代码块**：第一版允许"围栏内任意内容"，结果把
 *     `- 结论：通过` 写进 ``` 里就能整体绕过（评审 R1 实测 exit=0）。
 *   - **事实区不许出现标题**：`# 已修改：…` 曾直接放行。
 *   - **必须至少有一条产物 + 一条验收 + 一条坐标或命令**：只贴模板的空包曾判合规。
 *   - **标准区逐字比对**：把结论塞在 `## 标准` 之后，第一版看不见。
 *
 * 用法：
 *   node scripts/harness/packet_check.cjs <packet.md> [--template=design|code]
 * 退出码：0 = 合规；1 = 有违规；2 = 用法/读文件失败
 */
'use strict';

const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const MAX_QUOTE_LINES = 5;

/**
 * 行内夹带：光校验"行的形状"不够——`- 范围：x.md（结论：通过）` 形状合法、内容违规。
 * 这一层只拦**结论式断言**，不拦正常路径与命令。
 */
const SMUGGLED = /结论\s*[：:]|已修改|已修好|建议合并|LGTM|APPROVE/i;

const RULES = {
  artifact: /^- 产物：(.+?) @ ([0-9a-fA-F]{40})$/,
  scope: /^- 范围：\S.*$/,
  accept: /^- 验收：\S.*#\S+$/,
  coord: /^- 坐标：`[^`]+:\d+`$/,
  cmd: /^- 命令：`[^`]+`$/,
  quote: /^> ?/,
};

/** 登记模板：评审标准 + 输出格式（整段逐字比对，空白归一化） */
const STANDARDS_TEMPLATES = {
  design: [
    '## 标准（逐条三态判定，不增不减）',
    '1. 权衡成立性：文档给出的决策理由是否真实成立？主动构造反例。',
    '2. 案例对照贴切性：引用外部/仓内案例时，相似点与差异是否如实陈述？',
    '3. 可编码性：每个被引用的类型是否有字段定义？每条量化标准是否有可达的验证路径？',
    '4. 来源支撑性：声明"依据某来源"的决策，该来源是否真的支撑它？',
    '',
    '## 输出（只输出这个结构，不要额外说明）',
    '## 结论：通过 / 存疑 / 证据不足',
    '| 项 | 判定 | 证据（命令输出 或 文件:行） |',
    '## 遗留疑点',
  ].join('\n'),
  code: [
    '## 标准（逐条三态判定，不增不减）',
    '1. 正确性：逻辑与边界条件是否成立？主动构造反例输入。',
    '2. 事实性：注释/文档里的路径、数字、命令是否与仓库实际一致？',
    '3. 可执行性：声称"会拦"的闸门，是否有注入式测试证明它真的非 0？',
    '4. 无夹带：改动是否超出声明的范围？有没有顺手改无关文件？',
    '',
    '## 输出（只输出这个结构，不要额外说明）',
    '## 结论：通过 / 存疑 / 证据不足',
    '| 项 | 判定 | 证据（命令输出 或 文件:行） |',
    '## 遗留疑点',
  ].join('\n'),
};

const normalizeBlock = (s) =>
  String(s)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

/** 事实区 = 文件开头到第一个二级标题之前；其后是模板区 */
function splitPacket(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const idx = lines.findIndex((l) => /^##\s/.test(l));
  if (idx < 0) return { facts: lines, tail: '', tailLine: -1 };
  return { facts: lines.slice(0, idx), tail: lines.slice(idx).join('\n'), tailLine: idx + 1 };
}

/**
 * @param {string} text
 * @param {{template?:'design'|'code'}} [opts]
 */
function packetCheckText(text, opts = {}) {
  const template = opts.template || 'design';
  const { facts, tail, tailLine } = splitPacket(text);
  const violations = [];
  const stats = { artifact: 0, scope: 0, accept: 0, coord: 0, cmd: 0, quote: 0, blank: 0 };

  let quoteRun = 0;
  facts.forEach((line, i) => {
    const n = i + 1;
    if (line.trim() === '') {
      quoteRun = 0;
      stats.blank += 1;
      return;
    }
    if (/^\s*```/.test(line)) {
      violations.push({ line: n, text: line, rule: 'UNEXPECTED_FENCE' });
      return;
    }
    if (/^#{1,6}\s/.test(line)) {
      violations.push({ line: n, text: line, rule: 'HEADING_IN_FACTS' });
      return;
    }
    if (RULES.quote.test(line)) {
      quoteRun += 1;
      stats.quote += 1;
      if (quoteRun > MAX_QUOTE_LINES) violations.push({ line: n, text: line, rule: 'QUOTE_TOO_LONG' });
      if (SMUGGLED.test(line)) violations.push({ line: n, text: line, rule: 'SMUGGLED_TEXT' });
      return;
    }
    quoteRun = 0;

    // 先判"行型是否在白名单里"，再判"行内有没有夹带"——两步分开，避免 else 挂错分支
    let recognized = false;
    if (RULES.artifact.test(line)) { stats.artifact += 1; recognized = true; }
    else if (RULES.scope.test(line)) { stats.scope += 1; recognized = true; }
    else if (RULES.accept.test(line)) { stats.accept += 1; recognized = true; }
    else if (RULES.coord.test(line)) { stats.coord += 1; recognized = true; }
    else if (RULES.cmd.test(line)) { stats.cmd += 1; recognized = true; }

    if (!recognized) {
      let rule = 'NOT_WHITELISTED';
      if (/^- 坐标：/.test(line)) rule = 'BAD_COORDINATE';
      else if (/^- 命令：/.test(line)) rule = 'BAD_COMMAND';
      else if (/^- 产物：/.test(line)) rule = 'BAD_ARTIFACT';
      else if (/^- 验收：/.test(line)) rule = 'BAD_ACCEPT';
      violations.push({ line: n, text: line, rule });
    } else if (/^- (范围|验收|命令)：/.test(line) && SMUGGLED.test(line)) {
      violations.push({ line: n, text: line, rule: 'SMUGGLED_TEXT' });
    }
  });

  // 最低事实门槛：空包不许过（评审 R1：只贴模板曾判合规）
  if (stats.artifact < 1) violations.push({ line: 0, text: '缺 - 产物：', rule: 'MISSING_ARTIFACT' });
  if (stats.accept < 1) violations.push({ line: 0, text: '缺 - 验收：', rule: 'MISSING_ACCEPT' });
  if (stats.coord + stats.cmd < 1) violations.push({ line: 0, text: '缺 - 坐标：或 - 命令：', rule: 'MISSING_EVIDENCE_POINT' });

  if (!(template in STANDARDS_TEMPLATES)) {
    violations.push({ line: 0, text: template, rule: 'UNKNOWN_TEMPLATE' });
  } else if (!tail) {
    violations.push({ line: 0, text: '', rule: 'MISSING_STANDARDS_SECTION' });
  } else if (normalizeBlock(tail) !== normalizeBlock(STANDARDS_TEMPLATES[template])) {
    violations.push({ line: tailLine, text: '标准区/输出区与登记模板不一致', rule: 'BAD_STANDARDS_SECTION' });
  }

  return { ok: violations.length === 0, violations, stats, template };
}

function packetCheck(packetPath, opts = {}) {
  return packetCheckText(readFileSync(resolve(packetPath), 'utf8'), opts);
}

function usage() {
  console.error('用法：node scripts/harness/packet_check.cjs <packet.md> [--template=design|code]');
  console.error('  事实区只允许：产物/范围/验收/坐标/命令/原文引用 + 空行；不许围栏、不许标题；标准区必须逐字等于登记模板');
}

function main(argv) {
  const file = argv.find((a) => !a.startsWith('--'));
  const tplArg = argv.find((a) => a.startsWith('--template='));
  const template = tplArg ? tplArg.split('=')[1] : 'design';
  if (!file || file === '-h' || file === '--help') {
    usage();
    return 2;
  }
  let r;
  try {
    r = packetCheck(file, { template });
  } catch (e) {
    console.error(`读不了评审包：${e.message}`);
    return 2;
  }
  if (r.ok) {
    const s = r.stats;
    console.log(`✓ 评审包合规（模板 ${r.template} · 产物 ${s.artifact} · 范围 ${s.scope} · 验收 ${s.accept} · 坐标 ${s.coord} · 命令 ${s.cmd} · 引用 ${s.quote}）`);
    return 0;
  }
  console.error(`✗ 评审包不合规：${r.violations.length} 处`);
  for (const v of r.violations) {
    const where = v.line ? `第 ${v.line} 行` : '文件级';
    console.error(`  [${v.rule}] ${where}：${v.text || '(缺失)'}`);
  }
  return 1;
}

module.exports = {
  packetCheck, packetCheckText, splitPacket, RULES, MAX_QUOTE_LINES, STANDARDS_TEMPLATES, normalizeBlock, SMUGGLED,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
