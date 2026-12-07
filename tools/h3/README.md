# H3 出片工具（本地 ComfyUI）

MiniMax H3 视频生成的本机调度脚本。**核心约束：16G 显存 + 32G 内存的机器上，
H3 出片和本地大模型常驻不能同时跑。** 本目录所有设计都是为了把这件事变得"不需人管"。

## 文件

| 文件 | 作用 |
|---|---|
| `h3_run.py` | ComfyUI 客户端：起服务、读工作流、改参数、提交、查状态、抽帧核对 |
| `h3_async.py` | 串行派单器：**主动卸载本地模型** → 起 ComfyUI → 渲染 → 释放显存 → 装回模型 |
| `lan_proxy.py` | 局域网 TCP 转发（手机访问工作台用，见文末） |

## 用法

```bash
# 出片（唯一推荐入口）
python tools/h3/h3_async.py go "文生视频（纯文字出片）" --prompt "..."

# 看最近一条结果
python tools/h3/h3_async.py result

# 列出历史任务
python tools/h3/h3_async.py list
```

跑完会打印视频绝对路径。单条 10 秒片约 **250~270 秒**。

## 为什么必须走 h3_async.py

`llama-server` 空闲时**不释放显存**（12.5G 一直占着），而且 `--n-cpu-moe` 还把 9.5G
专家层压在内存里。此时直接把 19.5G 的 H3 塞进 ComfyUI，会导致：

```
ComfyUI 卡在 0/4 Model Initializing → /queue 接口完全无响应（20s 超时）
内存被吃光（31.8G 只剩 0.1G）→ 整机僵死，只能杀进程
```

`h3_async.py` 的顺序是**进程级串行**：等 nova 吐完最后几个 token（默认 8 秒），
然后**主动把本地模型请下卡**，再开渲。

```
POST {模型服务}/v1/unload   ← 显存 13.2G → 0.9G（2 秒），内存也一起还
  → 确认空闲 ≥ 11000 MiB
  → 起 ComfyUI 渲染
  → 渲完 /free 卸 ComfyUI 权重
  → POST {模型服务}/v1/load  ← 17 秒装回来，会话和上下文都在
```

### 两种后端（自动探测 `GET /v1/models`）

| 端口 | 服务 | 让位方式 | 恢复 |
|---|---|---|---|
| **8081** | Basalt | `POST /v1/unload`，**2 秒腾干净** | `POST /v1/load`，约 17 秒 |
| 8080 | llama.cpp | 无此接口 → 退回"等它自己 `--sleep-idle-seconds`" | 下次请求自动唤醒 7~9 秒 |

改地址用 `NOVA_LM_BASE`（逗号分隔多个候选）。**装了 Basalt 就优先用它**：
不用赌空闲超时，机器多忙都能立刻腾出卡。

实测（2026-12-07，Basalt v0.7.1 + 256K 上下文）：
`卸载 2.0s → 渲染 270.3s → /free → 装回 17.5s`，全程无人干预，
最终显存回到 13260 MiB、`loaded=true`。

## 硬拦截

`h3_run.submit()` 入口会先查空闲显存，不足 `NEED_FREE_MIB = 11000` 直接拒绝执行，
并在报错里写明正确命令。**这是刻意的**——靠提示词约束小量化模型（35B IQ2）
不可靠，实测它会在读到规则后仍然直接 submit。`--force` 只留给人工兜底。

## 两个容易踩的坑

**1. 提示词在图里是连线，不是字符串字段**

H3 工作流的提示词走 `PrimitiveStringMultiline(节点1) → MiniMaxH3ImageToVideo(节点131).prompt`。
早期版本只改字符串字段，于是 `--prompt` **静默失效**：任务成功、视频正常生成，
但内容完全是随机的。现在由 `_set_prompt()` 顺着连线找到源头节点。

**出片后一定要抽一帧看画面**，别只看 `status=success`。

**2. 文本编码器只能用 32B**

`qwen3vl_8b_int8` 会直接崩：

```
mat1 and mat2 shapes cannot be multiplied (12x4096 and 5120x5376)
```

8B 隐层 4096，H3 要 5120，不兼容。只能用 15.7G 那个 32B 编码器。

## 运行期数据

`job.json` 里有完整提示词，落在 **`workspace/.h3queue/`**（被 `.gitignore` 忽略），
不写进仓库目录。可用 `NOVA_H3_QUEUE` 环境变量改到别处。

## lan_proxy.py

Windows 防火墙对 WorkBuddy 自带的 `node.exe` 有显式 Block 规则（改它要管理员），
而 `workbuddy/.../vendor/python/python.exe` 有一条"TCP 入站任意端口允许"的现成规则。
用它起 TCP 转发，手机才能访问 nova 工作台：

```
手机 → <局域网IP>:53890 → 127.0.0.1:53888 (nova)
```

只转发字节流、不解析 HTTP，所以 WebSocket 也能过。
