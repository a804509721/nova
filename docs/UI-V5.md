# 界面视觉体系 v5 · 接手说明

> ⚠️ 视觉层已被 **v6「工单纸」** 取代（2026-11-13）：样式仍写在同一个 `v5.css` 里，
> 方向与令牌见 `docs/UI-V6.md`。本文的分层结构、断点、权重坑依然有效，配色相关的内容已过期。

在**新会话**里继续改 Nova 界面时，先读这一页，不用重新审计一遍。

写于 2026-11-13，对应提交 `18990b4`（已推送 `origin/main`）。

---

## 0. 当前状态

| 项 | 值 |
|---|---|
| 仓库 | `D:\aiworkspace\nova` |
| 分支 | `main`，与 `origin/main` 同步 |
| 界面版本 | CSS 第五层 `v5.css`，最后加载，压过前面四层 |
| 服务 | `http://127.0.0.1:53888/`，端口在 `apps/shell/src/config.js:73`（`NOVA_PORT` / `PORT` 可覆盖） |
| 启动 | `npm run dev`（= `node start.js --no-open`） |
| 回退点 | 分支 `backup/ui-v5-8fa74c6`（重构前）、`wip/agent-rewrite-1112`（另一 agent 的改造快照） |

代码已全部提交，工作区干净。这份文档是唯一新增内容。

---

## 1. 样式分层：谁是权威层

`apps/shell/web/index.html` 的加载顺序就是优先级顺序（同权重下后者胜）：

```
1. app.css        932 行   基础/移动优先，最老的一层
2. desktop.css    204 行   桌面布局覆盖（内含 id+class 选择器，权重偏高）
3. theme.css     1054 行   v4.1 "Daylight" 设计系统
   ── vendor/hljs-theme.css、vendor/xterm/xterm.css ──
4. tokens.css     166 行   设计令牌真源（另一 agent 引入）
5. modern.css     860 行   组件外观（另一 agent 引入，配套 tokens）
6. v5.css         549 行   ← 当前权威层
```

**改了样式没生效，九成是被更高层压住，或同层权重不够。** 排查顺序：v5.css → modern.css → theme.css → desktop.css → app.css。

两个令牌文件并存的历史原因：`v5.css` 和 `tokens.css`/`modern.css` 来自两条独立的改造线，2026-11 合并进 `main`。合并时选择**不删任何一方**：

- v5 覆盖到的部分以 v5 为准；
- v5 没写到的组件（应用卡 `.appframe`、事件流按钮 `.rl-ev`、`.fork` 等）继续由 modern.css 兜着。

### 令牌覆盖关系（动配色前必看）

实测对比两个文件的 `:root` 键集合：

| | 数量 | 说明 |
|---|---|---|
| tokens.css 定义 | 70 | |
| v5.css 定义 | 54 | |
| **两边同名** | **31** | `--bg` `--bg2` `--bg3` `--bg4` `--side-bg` `--border` `--border-soft` `--border-lit` `--text` `--muted` `--muted2` `--accent` `--accent2` `--danger` `--warn` `--user` `--user-text` `--accentRGB` `--nx-ins-w` `--shadow` `--glow` … 同名值 **以 v5 为准**，tokens 里那 31 个当前不生效 |
| 仅 tokens 有 | 39 | `--nx-*` `--s-1..9` `--fs-1..7` `--r-xs..xl` `--lh-*` `--sans` `--mono` `--dur*` `--shadow-lg` 等，modern.css 在用，仍生效 |

**落点：改颜色 → `v5.css`；改 modern.css 用到的那套刻度 → `tokens.css`。**

---

## 2. 改哪里：落点表

| 想改的 | 动哪个文件 | 备注 |
|---|---|---|
| 配色、画布深浅、卡片层次 | `css/v5.css` 的 `:root` / `:root[data-theme]` | 浅色与深色 `dark-blue` 两套，键名必须成对出现 |
| 间距、字号、圆角刻度 | 同上（`--s1..s7` `--t-*` `--r1..r4`） | |
| 内容列宽度 | 同上（`--col-w:840px` / `--list-w:880px` / `--gutter`） | 断点处另有覆盖，见第 4 节 |
| 某组件的结构/外观 | `css/v5.css` 对应章节 | 别改 theme.css 的颜色 |
| modern 专属组件（应用卡、事件流按钮） | `css/modern.css` | 用 `--s-*` `--fs-*` `--r-*` 刻度 |
| 会话列表的 DOM 结构 | `js/views/conv.js` | 两行结构：标题独行 + 元信息行 |
| 检查器开合 | `js/shell-enhance.js:175-191` | 状态类 `body.ins-open` |

业务脚本与 v5 的耦合只有 3 处：检查器开关（`shell-enhance.js`）、会话项模板与模型名缩写（`conv.js`）、遮罩点击分流（`shell-enhance.js`）。其余全在 CSS 里。

---

## 3. 设计令牌

```css
/* 间距：8pt 主档，4 为半档 */
--s1:4  --s2:8  --s3:12  --s4:16  --s5:20  --s6:24  --s7:32   (px)

/* 字号阶梯 */
--t-cap:11px    元信息、标签（下限，全站不再出现 9px）
--t-sm:12px     次级说明
--t-base:13.5px 正文
--t-md:14px     消息正文
--t-lg:16px     区块标题
--t-xl:19px     页面标题

/* 圆角 */
--r1:8  --r2:12  --r3:16  --r4:20   (px)

/* 阴影：只用于"浮起"的层，卡片一律最轻 */
--sh1  卡片
--sh2  输入区、悬浮条
--sh3  抽屉、弹层

/* 内容列 */
--col-w:840px   对话列
--list-w:880px  列表类视图（任务/文件/技能/MCP/应用/设置）
--gutter:24px   两侧最小留白
```

内容列居中的统一公式（顶栏、消息区、输入区共用，保证左边界重合）：

```css
padding-left / padding-right:
  max(var(--gutter), calc((100% - var(--col-w)) / 2 + var(--gutter)));
```

断点处的令牌重写：

| 断点 | 变化 |
|---|---|
| ≤1280px | `--col-w:800` `--list-w:840` `--gutter:20`；侧栏 248px；`.cp-model .sel .sec` 隐藏 |
| ≤1100px | `--col-w:100%` `--list-w:100%` `--gutter:18` |
| ≤900px | 侧栏转 `position:fixed` 抽屉（`translateX(-102%)`，宽 282px / 86vw，z 160） |
| ≤640px | `--gutter:14`；顶栏 48px；模型选择器隐藏（`display:none`）；隐藏 `.nx-composer-foot` |
| ≤340px | 状态只留圆点 |

---

## 4. v5.css 的章节

文件按这个顺序排列，改哪块直接跳到对应小节：

1. 设计令牌
2. 基础与排版（body 底色、字体栈、去掉 `body::before` 光晕）
3. 骨架（`.app` 高度、`.main`、`--nx-ins-w:0px`）
4. 侧栏（264px、`.cp-nav` 改 4 列网格 52px 高）
5. 顶栏（52px，标题与内容列同左边界）
6. 消息流（`#msgs` 840px 居中，助手消息成块）
7. 输入区（`.inputbar` 一个盒子，textarea `order:-1` 挪左）
8. 检查器（右侧 `fixed` 浮层抽屉 320px，`body.ins-open` 控制）
9. 通用视图 / 列表 / 卡片 / 表单
10. 响应式

---

## 5. 这一轮修掉的真实问题

| 问题 | 根因 | 修法 |
|---|---|---|
| 整页发灰、没重点 | 四层表面近同色（对比度 1.03–1.11:1），结构只靠 1px 边框撑（1.25:1） | 压深画布 + 白卡片 + 最轻阴影，层次比 1.19:1 |
| 检查器白占 300px | `--nx-ins-w:300px` 参与布局 | 改 0px，`fixed` + `translateX` 浮层，`body.ins-open` 开合 |
| 底部导航吃 259px | 9 个入口竖排 | `.cp-nav` 改 4 列网格，高度降到 123px |
| 三条边互不相等 | `#msgs` 840 / `.inputbar` 800 / `.composer` 864 | 统一内容列公式，1920 下消息卡与输入框右边界 1488 对 1488 |
| 列表页贴左、右侧大片空白 | `desktop.css` 用 `#viewTasks .tasklist{margin-left:20px}` 这类 id+class 选择器钉死边距 | v5 写同权重 id 选择器 + `margin:auto!important` |
| 手机侧栏抽屉整屏发虚 | `.app{z-index:1}` 创建层叠上下文 → body 下 `.nx-scrim`(140) 整体压过抽屉(160)，且带 `backdrop-filter:blur` | `.app{position:relative;z-index:auto}` |
| 检查器首屏 15 秒显示「0 / — / 0」 | 首屏 `currentConvId()` 未就绪，只能等 15s 轮询自愈 | `conv.js` 加 MutationObserver，列表一变就补 `loadInsights()` |
| 会话标题被挤成 5 个字 | 模型全名（`Nova 内核 (DeepSeek V4.1 Flash)`）挤占一行 + 前 28 字 markdown 预览 | 模型名只取首个词（`shortModelLabel`），删掉 preview |
| 390px 输入框占位文案被裁 | `modern.css` 的 `.inputwrap #q`（id 权重）压过 v5 的 `.inputwrap textarea`，textarea 只剩 134px | v5 改同权重 `.inputwrap textarea,.inputwrap #q` |
| 内核中文报错全乱码 | `_desktop.py` 的 `_PS_WRAP` 没钉输出编码，PowerShell 5.1 按 OEM(gbk) 写 stdout，`run_ps` 按 utf-8 读 | 脚本前缀设 `[Console]::OutputEncoding=UTF8`，`test_desktop_tools` 21 全过 |

---

## 6. 已知坑

**① id 权重。** `modern.css` 和 `desktop.css` 里有大量 `#q` `#send` `#viewTasks .tasklist` 这类 id 选择器。v5 里与其打架的规则必须**带上同样的 id**，否则权重永远输（`.inputwrap textarea` = 0,1,1 < `.inputwrap #q` = 1,1,0）。

**② 层叠上下文。** 给 `.app` 加任何 `z-index` 都会把侧栏抽屉困在里面，被 body 下的遮罩压住。当前 `z-index:auto`，改之前先想清楚。

**③ 前端改了要重启服务。** `apps/shell/src/index.js:32` 的 `buildVer = Date.now().toString(36)` 只在启动时算一次，注入到所有 `?v=` 引用。HTML 模板是每次请求实时读盘的（改 HTML 立刻生效），但 CSS/JS 的 `?v=` 不变，浏览器仍用旧缓存 —— 改完 CSS 不重启就看不到效果。

**④ 截图脚本不在仓库里。** `.tmp/` 被 `.gitignore` 忽略，`.tmp/tools/shot.cjs`（无头 Edge + CDP）新克隆拿不到，需要重建。两个已知坑：
- `--user-data-dir` 必须是**绝对路径**（`path.resolve`），传相对路径 Edge 不起调试端口，报 `edge fail`；
- `EXPR=$(cat probe.js); node shot.cjs --eval "$EXPR"` 必须分两段写，写在一行里 `$EXPR` 不会展开。

**⑤ 两个令牌文件。** 见第 1 节的覆盖表。改颜色改 `v5.css`，改刻度改 `tokens.css`，两处写同名值只会互相盖。

---

## 7. 验证方法

```bash
npm run check          # 全仓语法检查（node --check 全量）
npm run test           # Node 测试，当前 22/22 文件通过
python -m unittest discover -s kernel/tests -t .   # Python 内核，14/14
```

界面回归按这几档截图核对（明/暗各一遍）：

`1920 / 1440 / 1280 / 1024 / 820 / 390 / 340`

量距用探针读 `getBoundingClientRect()`，不要目测。关键断言：

- `#msgs`、`.inputbar`、`.chathead` 的左右边界应重合（1920 下实测 1488 / 1488）；
- 各视图标题与内容左边界一致（1440 下实测均为 436px）；
- 横向溢出：≥820 应为 0；手机端若出现 `translateX(-286px)` 的项目属侧栏正常收起。

---

## 8. 没做的

- **手机端只处理了两处硬伤**（顶栏图标被压扁、标题只剩 5 字），按选定档位「桌面为主，手机能用就行」，其余维持原样。审计时量到 29 个触控目标 <40px，本轮只补了顶栏图标（32px）、输入区图标（36px）、发送键（40px）三处。
- 会话锁 `runningConvs` 的僵尸锁检测。
- 内核 `list_directory` 被 path_guard 拦、terminal 成为万能后门这两个 P1 设计取舍。
- `theme.css`（1054 行）与新四层的关系没有清理，仍是历史遗留的第三层；新增样式不要往里写。
