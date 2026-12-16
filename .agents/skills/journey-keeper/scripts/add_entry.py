#!/usr/bin/env python3
"""journey-keeper (day by day): 向 journey.md 原子化追加「当天一节」。

用法:
    python3 add_entry.py <journey.md> --title T \
        [--done D]... [--decision K]... [--output O]... [--pitfall P]... [--next N]... \
        [--date YYYY-MM-DD] [--merge-day]

行为:
- 主键是**日期**，不生成任何全局 Entry 编号（编号是并行撞号的根源）
- 新节**按日期插入到正确位置**（时间正序）；补记昨天不会跑到今天后面
- 同一天已有节时**默认另起新节**（并行安全）；`--merge-day` 则合并进当天最后一节
  （同名 bullet 接到该行末尾，不新增重复字段）
- 头部「最近更新」只前进不后退
- 文件不存在时创建骨架
"""
import argparse
import datetime
import re
import sys

DAY_HEAD = "## 日志（day by day · 时间正序）"
FIELDS = [
    ("done", "做了什么"),
    ("decision", "关键判断"),
    ("output", "产出"),
    ("pitfall", "坑与教训"),
    ("nxt", "下一步"),
]

SKELETON = f"""# Journey
> 最近更新：{{date}}

## 项目概览

（待填写）

## 决策记录（不可回退项）

| 决策 | 结果 | 理由 |
|---|---|---|

{DAY_HEAD}

## 下一步

"""



def render(date, title, groups):
    lines = [f"### {date} · {title}", ""]
    for key, label in FIELDS:
        vals = groups.get(key) or []
        if vals:
            lines.append(f"- **{label}**：" + "；".join(vals))
    return "\n".join(lines) + "\n"


def day_region(text):
    """返回 (region_start, region_end)：日志区正文的范围。没有日志区时返回 None。"""
    m = re.search(r"^" + re.escape(DAY_HEAD) + r"\s*$", text, re.M)
    if not m:
        return None
    rest = text[m.end():]
    m_next = re.search(r"^## ", rest, re.M)
    end = m.end() + (m_next.start() if m_next else len(rest))
    return (m.end(), end)


# 日期节匹配式与闸门同形状（` · ` 可有可无），两处口径一致（红线四）。
ANY_DAY_RE = re.compile(r"^### (\d{4}-\d{2}-\d{2})(?:\s.*)?$", re.M)


def _region_hits(text, region):
    """日志区 [region[0], region[1]) 内的日期节 match 列表。

    插入点必须留在日志区内：日期节一旦落到 `## 下一步` 之后，后续写入会继续错位。
    区外的节既不参与查找、也不作为回退点。
    """
    lo, hi = region
    return [m for m in ANY_DAY_RE.finditer(text) if lo <= m.start() < hi]


def insert_pos(text, date, region):
    """按日期正序找插入点（绝对字节偏移），作用域 = 日志区。

    找不到更晚日期时落在日志区末尾（下一个 `## ` 之前），而不是文件末尾：
    后者会把新节写进 `## 下一步` 之后的无保护区。
    """
    for m in _region_hits(text, region):
        if m.group(1) > date:
            return m.start()
    return region[1]


def merge_into_day(text, date, groups, region=None):
    """把字段并入当天最后一节；同名 bullet 接到该行末尾。返回新文本或 None（当天无节）。

    用与闸门同形状的 ANY_DAY_RE 在日志区内找当天节（` · ` 可有可无）。
    region 为 None 时才退化为整篇扫描（仅供测试与外部调用者）。
    """
    pool = _region_hits(text, region) if region else list(ANY_DAY_RE.finditer(text))
    hits = [m for m in pool if m.group(1) == date]
    if not hits:
        return None
    last = hits[-1]

    abs_sec_start = last.start()              # 标题行起点（绝对）
    abs_head_end = last.end()                 # 标题行终点（绝对）
    nxt = re.search(r"^(?:### |## )", text[abs_head_end:], re.M)
    abs_sec_end = abs_head_end + nxt.start() if nxt else len(text)

    section = text[abs_sec_start:abs_sec_end]

    for key, label in FIELDS:
        vals = groups.get(key) or []
        if not vals:
            continue
        joined = "；".join(vals)
        pat = re.compile(rf"^- \*\*{re.escape(label)}\*\*：(.*)$", re.M)
        m = pat.search(section)
        if m:
            section = section[: m.end()] + "；" + joined + section[m.end():]
        else:
            bullets = list(re.finditer(r"^- \*\*.*$", section, re.M))
            if bullets:
                pos = bullets[-1].end()
                section = section[:pos] + f"\n- **{label}**：{joined}" + section[pos:]
            else:
                # 节里没有任何 bullet：接在标题行之后
                head_end = re.search(r"^### .*$", section, re.M).end()
                section = section[:head_end] + f"\n\n- **{label}**：{joined}" + section[head_end:]

    return text[:abs_sec_start] + section + text[abs_sec_end:]


def bump_updated(text, date):
    m = re.search(r"^> 最近更新：(\d{4}-\d{2}-\d{2})", text, re.M)
    if not m:
        return text
    if m.group(1) >= date:              # 只前进不后退
        return text
    return re.sub(r"^> 最近更新：.*$", f"> 最近更新：{date}", text, count=1, flags=re.M)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("path")
    ap.add_argument("--title", required=True)
    ap.add_argument("--done", action="append", default=[])
    ap.add_argument("--decision", action="append", default=[])
    ap.add_argument("--output", action="append", default=[])
    ap.add_argument("--pitfall", action="append", default=[])
    ap.add_argument("--next", dest="nxt", action="append", default=[])
    ap.add_argument("--date", default=None, help="覆盖日期（补记用），默认今天")
    ap.add_argument("--merge-day", action="store_true", help="合并进当天最后一节，而不是另起新节")
    a = ap.parse_args()

    if not a.done:
        print("ERROR: 至少给一条 --done（「做了什么」必填）", file=sys.stderr)
        return 2

    date = a.date or datetime.date.today().isoformat()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        print(f"ERROR: --date 必须是 YYYY-MM-DD，收到 {date}", file=sys.stderr)
        return 2

    groups = {"done": a.done, "decision": a.decision, "output": a.output,
              "pitfall": a.pitfall, "nxt": a.nxt}

    try:
        text = open(a.path, encoding="utf-8").read()
    except FileNotFoundError:
        text = SKELETON.format(date=date)

    region = day_region(text)
    if region is None:
        # 没有日志区：插在「## 历史 Entries」或「## 下一步」之前，或文件尾
        anchor = re.search(r"^## (历史 Entries|下一步)", text, re.M)
        pos = anchor.start() if anchor else len(text.rstrip("\n")) + 1
        text = text[:pos].rstrip("\n") + f"\n\n{DAY_HEAD}\n\n" + text[pos:].lstrip("\n")
        region = day_region(text)

    if a.merge_day:
        merged = merge_into_day(text, date, groups, region)
        if merged is not None:
            text = bump_updated(merged, date)
            with open(a.path, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            print(f"OK: 已合并进 {date} 当天最后一节 → {a.path}")
            return 0
        print(f"NOTE: {date} 当天没有节，改为新建", file=sys.stderr)

    pos = insert_pos(text, date, region)
    section = render(date, a.title, groups)
    new_text = text[:pos].rstrip("\n") + "\n\n" + section + "\n" + text[pos:].lstrip("\n")
    new_text = bump_updated(new_text, date)

    with open(a.path, "w", encoding="utf-8", newline="\n") as f:
        f.write(new_text)

    print(f"OK: {date} 新节已插入 → {a.path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
