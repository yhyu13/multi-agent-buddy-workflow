#!/usr/bin/env node
/**
 * 分支名规则 —— **唯一真源**（pre-commit 闸门与 harness 车道生成共用）
 *
 * 为什么抽出来：harness 给车道建的分支必须能过仓库闸门。两份正则必然漂移，
 * 一旦漂移就是「harness 自己建的分支自己提交不了」：两份正则必然漂移。
 * 红线 4：同一判据只允许一份实现，正则同样适用。
 *
 * 生成规则（harness 用）：`<type>/<issue>-<slug>-<laneId>[-<suffix>]`
 * - **issue 必须在里面**：slug 只是名字，不带 run 身份；两个不同 issue 同 slug 会撞。
 * - **不做随机化**：随机分支名在评审与审计时不可读，还会把「同一刀重跑」变成一堆孤儿分支。
 * - 同一 issue 视为**同一条刀**（重跑走 `dispatch` 幂等）；确实要并存时用 `flow.branchSuffix`，
 *   它同时进分支名与 worktree 目录（`laneNamespace` 是唯一出处）。
 */

'use strict';

/** 允许的分支前缀。历史命名前缀豁免，避免老分支被一刀切拦死。 */
const BRANCH_PATTERNS = [
  { re: /^(feat|fix|docs|chore|refactor|test|perf|ci|build)\/[a-z0-9][a-z0-9._-]*$/, label: '新规范' },
  { re: /^(cindy|brainstorm|journey|skill|deploy)\//, label: '历史命名（豁免）' },
];

/** 可用于**生成**新分支的类型（历史豁免前缀不可用于生成） */
const BRANCH_TYPES = ['feat', 'fix', 'docs', 'chore', 'refactor', 'test', 'perf', 'ci', 'build'];

/** 生成器自检用：只认「新规范」，不认历史豁免 */
const GENERATED_BRANCH_RE = BRANCH_PATTERNS[0].re;

/** 生成物是否合规（harness 派生完必须过这条） */
function isValidBranch(branch) {
  return typeof branch === 'string' && GENERATED_BRANCH_RE.test(branch);
}

/**
 * 把任意字符串洗成可用作分支名的一段。
 *
 * 除了闸门正则要求的 `[a-z0-9._-]`，还要满足 `git check-ref-format` 的额外禁忌：
 * `..` / `@{` / 结尾 `.lock`（正则允许但 git 拒收，漏掉就会「正则说合规、git 建不出来」）。
 *
 * **裁尾与剥 `.lock` 必须反复迭代**：评审实测 `a.lock.` 先裁尾得到 `a.lock`，
 * 若 `.lock` 只剥一次且剥在裁尾之前，最终 ref 仍以 `.lock` 结尾 → git 拒收而正则放行。
 */
function branchSlug(s) {
  let out = String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-') // 空格、斜杠、中文、~^:?*[\@{ 一律折成 -（@{ 由本行覆盖，无需单列）
    .replace(/-{2,}/g, '-')
    .replace(/\.{2,}/g, '.'); // git 拒收 ..

  let prev;
  do {
    prev = out;
    out = out.replace(/\.lock$/, '').replace(/^[-.]+|[-.]+$/g, '');
  } while (out !== prev); // 剥完可能露出新的 `.` / `-`，再裁一次

  if (!out) return 'x';
  // 首字符可能仍是 `_`（`_scratch` → `_scratch`），而闸门正则要求 alnum 开头 → 前置 l。
  // 第 2 轮评审实测：删掉这行会让 `slug='_scratch'` 直接抛错（注释里"不可达"的断言是错的）。
  if (!/^[a-z0-9]/.test(out)) out = `l${out}`;
  return out;
}

/**
 * 车道的**命名空间**：`<issue>-<slug>[-<suffix>]`。
 *
 * 分支名与 worktree 目录**必须共用这一个函数**——两处各算一遍就会漂：
 * suffix 只进分支不进目录时，同一 issue 想靠 suffix 并存两条车道，第二次 dispatch 必撞目录
 * （第一轮评审实测：文档给了补救方案，代码却是假的）。
 *
 * @param {{issue:number, slug:string, suffix?:string}} p
 * @returns {string} 形如 `136-harness-v11` 或 `136-harness-v11-r2`
 */
function laneNamespace({ issue, slug, suffix }) {
  if (!Number.isInteger(issue) || issue <= 0) {
    throw new Error(`issue 必须是正整数（命名空间要带 run 身份，否则不同 issue 同 slug 必撞）：${JSON.stringify(issue)}`);
  }
  const sfx = suffix ? `-${branchSlug(suffix)}` : '';
  return `${issue}-${branchSlug(slug)}${sfx}`;
}

/**
 * 车道分支名：`<type>/<issue>-<slug>-<laneId>[-<suffix>]`
 *
 * **issue 必须进命名**：slug 只是一个名字，不携带 run 身份。两个不同 issue 若起同一个 slug
 * （两条独立 flow 可能挑同一个 slug），只靠 slug 必然撞在
 * `git worktree add -b <branch>` 上——spec 再不同也一样撞。
 * issue 号是「一条刀」的天然身份（门禁：一个 issue 一条刀），可读、不随机、全局唯一。
 *
 * @param {{type?:string, issue:number, slug:string, laneId:string, suffix?:string}} p
 * @returns {string} 形如 `fix/136-harness-v11-lane-docs`
 */
function deriveBranch({ type = 'feat', issue, slug, laneId, suffix }) {
  if (!BRANCH_TYPES.includes(type)) {
    throw new Error(`branchType 非法：${JSON.stringify(type)}（合法：${BRANCH_TYPES.join('|')}）`);
  }
  const base = `${type}/${laneNamespace({ issue, slug, suffix })}-${branchSlug(laneId)}`;
  const full = base;
  // 生成本身就是承诺：不合规当场炸，不要留到 pre-commit 才发现
  if (!isValidBranch(full)) {
    throw new Error(`派生出的分支名不合闸门规范：${JSON.stringify(full)}（这是生成器缺陷）`);
  }
  return full;
}

module.exports = {
  laneNamespace,
  BRANCH_PATTERNS,
  BRANCH_TYPES,
  GENERATED_BRANCH_RE,
  isValidBranch,
  branchSlug,
  deriveBranch,
};
