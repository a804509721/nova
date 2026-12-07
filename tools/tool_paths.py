# -*- coding: utf-8 -*-
"""外部工具路径统一解析。

D 盘整理炸过一次 ComfyUI 路径（0ef413e 才改成候选探测），随后发现 H3 /
night_run 里还写着 D:\\nova\\... 这种搬家前的老路径——脚本看着在，实际全坏。

这里只做三件事：
  1. 所有根路径的候选集中在 tool-paths.json
  2. NOVA_TOOL_<键名大写> 环境变量可临时覆盖（CI、换机器不用改文件）
  3. 相对路径一律以仓库根为基准，不再依赖当前工作目录

失败时抛 SystemExit 并说清改哪儿，不静默返回一个不存在的路径。
"""
from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Iterable

TOOLS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TOOLS_DIR.parent
CONFIG_PATH = TOOLS_DIR / "tool-paths.json"


def _config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise SystemExit(f"外部工具配置读不了：{CONFIG_PATH}（{e}）")


def _candidates(key: str) -> list[str]:
    env = os.environ.get("NOVA_TOOL_" + key.upper())
    if env:
        return [env]
    cfg = _config()
    value = (cfg.get("roots") or {}).get(key)
    if not value:
        raise SystemExit(f"tool-paths.json 里没有 roots.{key}")
    return [value] if isinstance(value, str) else list(value)


def _existing(cand: str) -> Path | None:
    """普通命令走 which；带路径分隔符的按目录/文件存在性判断。"""
    expanded = os.path.expandvars(os.path.expanduser(cand))
    p = Path(expanded)
    if not p.is_absolute():
        # "." 与仓库内相对路径都以仓库根为基准
        p = REPO_ROOT / p
    if p.exists():
        return p.resolve()
    if os.sep not in expanded and "/" not in expanded:
        found = shutil.which(expanded)
        if found:
            return Path(found).resolve()
    return None


def root(key: str) -> Path:
    for cand in _candidates(key):
        hit = _existing(cand)
        if hit is not None:
            return hit
    raise SystemExit(
        f"找不到外部工具 {key!r}，试过：{_candidates(key)}。"
        f"请改 {CONFIG_PATH.name} 的 roots.{key}，或设 NOVA_TOOL_{key.upper()}。"
    )


def rel(key: str) -> str:
    value = (_config().get("rel") or {}).get(key)
    if not value:
        raise SystemExit(f"tool-paths.json 里没有 rel.{key}")
    return value


def path(root_key: str, rel_key: str | None = None) -> Path:
    p = root(root_key)
    return p / rel(rel_key) if rel_key else p


def check_all() -> dict[str, tuple[bool, str]]:
    """启动自检：返回每个键的 (是否可用, 实际路径或原因)，不抛异常。"""
    out: dict[str, tuple[bool, str]] = {}
    for key in (_config().get("roots") or {}):
        try:
            out[key] = (True, str(root(key)))
        except SystemExit as e:
            out[key] = (False, str(e).split("，试过")[0])
    return out


def main() -> int:
    results = check_all()
    bad = 0
    for key, (ok, detail) in results.items():
        print(("[ok]   " if ok else "[MISS] ") + key + "  " + detail)
        bad += 0 if ok else 1
    print(f"\n{len(results) - bad}/{len(results)} 个外部工具路径可用")
    return 1 if bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
