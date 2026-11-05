# -*- coding: utf-8 -*-
"""Commit & push the Codex-parity feature batch."""
import subprocess

msg = """feat: 对标 Codex 能力补齐（7 项）

内核新增三工具 + 通道：
- ask_user：阻塞式提问全链路（内核→chat/userInputRequest 双向RPC→前端弹卡片→回答回传），端到端实测通过
- update_plan：任务计划清单快照推送（chat/plan 通知→前端可勾选卡片，原地更新）
- view_image：本地图片注入对话（读文件→base64→多模态 user 消息，provider 原生支持）

修复（上次 SSH 失败根因）：
- shell 工具 Windows 下改用 PS 优先（pwsh→内置 PS 回退），错误输出带 shell 标识帮模型自我纠正方言
- 系统提示声明实际 shell（环境事实，非行为指令）
- 外壳启动清理遗留 running/waiting 会话（重启中断的 run 落定状态，不再永远"运行中"）
- self_healer 透传 context（原 execute_fn 不传 context，workspace/回调全丢）

其他：
- agent_loop：PreToolUse/PostToolUse hooks 机制（pre 返回字符串=带理由拒绝）
- prompt_builder：项目根 AGENTS.md/CLAUDE.md 自动注入（截断 6KB）
- 前端：任意文件附件（文本小文件直接注入内容，其余上传带路径），复用已有图片/视频链路
- 砍掉：子agent中途交互（delegate 是等结果语义，群聊已覆盖，避免过度设计）

测试：内核 7/7、Node 5/5、ask-user e2e 通过、view_image 真实 PNG 通过"""

subprocess.run(['git', 'add', '-A'], check=True)
subprocess.run(['git', 'commit', '-q', '-m', msg], check=True)
subprocess.run(['git', 'push', 'origin', 'main', '-q'], check=True)
log = subprocess.run(['git', 'log', '--oneline', '-1'], capture_output=True, text=True)
print('pushed:', log.stdout.strip())
