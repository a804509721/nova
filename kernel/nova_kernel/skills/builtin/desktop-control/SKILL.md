---
author: nova_kernel
description: 操作桌面/本地应用（ComfyUI、Photoshop、资源管理器等）：先看、再动、再核对
enabled: true
name: desktop-control
tags:
- desktop
- gui
- screenshot
- automation
version: 1.0.0
---

# 桌面与应用操作

适用于任何"界面在屏幕上、没有好用命令行"的任务：ComfyUI、剪映、微信、资源管理器、Photoshop、游戏启动器……

核心原则：**先看 → 定位 → 动一下 → 再看**。一次只动一步，动完必看。

## 三步闭环

1. **看**：`screenshot`
   整屏截一次，描述你看到的界面：有哪些窗口、哪个在前、按钮在哪、有没有报错弹窗。
2. **定位**：`ui_action list_windows`
   拿到每个窗口的标题和 `x,y,宽×高`。真实坐标 = 窗口左上 + 你目测的相对偏移。
   **不要凭记忆或猜测写坐标**——先列窗口，再算。
3. **动**：`ui_action focus_window` → `click/type/key`
   交互前一定先聚焦窗口，否则点击会落到别的窗口上。
   动完立刻再 `screenshot` 核对：画面没变 = 这次动作没生效，别连续盲点。

## 常见坑（都是踩过的）

- **不要连续点击**。点一次、截一次、看一次。连点三次的代价是三次错误的叠加，且你不知道错在哪一步。
- **输入中文用 `type`**（内部走剪贴板 + Ctrl+V），不要用 SendKeys 逐字敲，中文会丢字。
- **快捷键用 `key`**：`^s`=Ctrl+S，`%{F4}`=Alt+F4，`{ENTER}`/`{TAB}`/`{ESC}`。
  在 ComfyUI 里用 `^v` 粘贴 workflow JSON 比手点节点快得多。
- **窗口标题要对得上**。标题是子串匹配，`"ComfyUI"` 能命中 `"ComfyUI - 主页"`。
  中文标题同理；匹配不到会明确报错，不会静默失败。
- **多显示器**：坐标是虚拟屏幕坐标，可能是负值（左屏在 x<0）。`list_windows` 返回的
  坐标就是这套坐标，直接用，不要再换算。

## 两类任务的不同打法

### A. 有 HTTP API 的应用（ComfyUI 属于这一类）

**界面只是壳，真正的接口在本地端口上。优先走 API，界面只用来核对结果。**

1. `terminal`：`curl http://127.0.0.1:8188/object_info` → 拿到**当前版本真实**的节点名和字段
2. 按返回值拼 workflow JSON（不要用记忆里的旧版本结构）
3. `curl -X POST http://127.0.0.1:8188/prompt` → 拿 `prompt_id`
4. 轮询 `GET /history/{prompt_id}` → 看 `status.completed` 和 `outputs`
5. `GET /view?filename=...` 取图落盘
6. `screenshot` 核对界面状态；`view_image` 核对出图不是黑图

这样即使 UI 改版、节点改名，你的流程也不会崩——因为每一步都是从真实接口读的。

### B. 纯 GUI 应用（没有 API）

1. `screenshot` 看初始状态
2. `list_windows` 找目标窗口和坐标
3. `focus_window` 激活
4. `click` / `type` / `key` 一步步来，**每步之后截屏**
5. 出错时先截屏留证据，再回退（Ctrl+Z / 关掉弹窗）

## 不可逆动作

回车发送、删除、支付、确认覆盖这类操作一旦生效就收不回。
做之前先 `screenshot` 留一张"操作前"的证据，做完再截一张"操作后"的，
这样出了问题能对着两张图说清发生了什么。
