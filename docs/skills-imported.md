# 从 GitHub 搬来的技能（2026-11-19）

来源：`anthropics/skills`（公开仓库，`api.github.com` 直读，无需登录）。
落点：`workspace/.nova/skills/<name>/SKILL.md`，已通过
`data/kernel-home/.nova/config.yaml` 的 `skills.extra_dirs` 注册，重启内核后可见。

| 技能 | 大小 | 对当前工作的用处 |
|---|---|---|
| `frontend-design` | 9.4KB | 直接对着这次 UI 重构：给的是"设计总监式"判断标准（先定视觉概念再落像素），不是组件清单 |
| `webapp-testing` | 3.9KB | 用真实浏览器验收（和我写的 `scripts/ui-measure.js` 一套路子，可互补） |
| `mcp-builder` | 11.1KB | 写 MCP server 的规范与脚手架 —— 没 GitHub 令牌时，用它把 Gitee MCP 写出来 |

没有搬的：`theme-factory`（含 `themes/` 目录与 PDF 展示，抓取两次失败，需要时再拉）、
`docx/pdf/pptx/xlsx`（当前用不上）、`skill-creator`（等要写自有技能时再装）。

## 怎么用

```bash
# 内核重启后
load_skill("frontend-design")     # 载入正文
load_skill("*")                   # 列全部技能和加载次数
```

## 注意

- 这些是**参考技能**，不是插件：只影响我的做法，不改代码。
- SKILL.md 是纯文本，跟着仓库走；`workspace/` 不进版本库，所以换机器要重拉（命令在下面）。

```bash
for s in frontend-design webapp-testing mcp-builder; do
  mkdir -p workspace/.nova/skills/$s
  curl -sL -o workspace/.nova/skills/$s/SKILL.md \
    "https://raw.githubusercontent.com/anthropics/skills/main/skills/$s/SKILL.md"
done
```

## 踩到的坑（已修）

1. `data/kernel-home/.nova/config.yaml` 里写 `skills.extra_dirs` **不生效**：
   `SkillManager` 只扫 `builtin` 和 `~/.nova/skills`，`extra_dirs` 是死配置。
   → 技能放进 `~/.nova/skills/<name>/SKILL.md`（本机是
   `/home/ubuntu/nova/data/kernel-home/.nova/skills/`）。
2. `Path.rglob("SKILL.md")` **不跟符号链接**，所以把技能目录 `ln` 过去扫不到。
   → `kernel/nova_kernel/core/skills.py::_scan_directory` 改成 `os.walk(followlinks=True)`。

验证（不需要重启，直接调加载器）：

```bash
HOME=/home/ubuntu/nova/data/kernel-home kernel/.venv/bin/python -c "
import sys; sys.path.insert(0,'kernel')
from nova_kernel.core.skills import SkillManager
print([s.name for s in SkillManager().scan()])"
# 期望含 frontend-design / mcp-builder / webapp-testing，共 10 个
```
