# 设计：角色包（Role Pack）

> 状态：设计稿（未实现）
> 目标：把助手的「人格 + 记忆 + 外观偏好」打包成一个可导出/导入/分享的文件夹，
> 像 HanaAgent 的角色卡那样，但接到 Nova 已有的三端人格体系上。
> 涉及：`persona-core.json`、`apps/shell/web/js/assistant.js`、
> `kernel/nova_kernel/core/prompt_builder.py`、`apps/shell/src/http-routes.js`、
> `apps/shell/src/memory-files.js`（记忆落盘处）

---

## 一、先定边界：角色包装什么，不装什么

这是整个设计的地基。装错了就等于把用户隐私塞进分享包里。

| 类别 | 装不装 | 理由 |
|---|---|---|
| 人格配置 `prompt_block` / `voice` / `name` / `address` / `essence` | ✅ 装 | 角色的"灵魂"，就是角色卡本身 |
| 当前性格档位、话痨档位 | ✅ 装 | 用户选的角色状态，属于角色的一部分 |
| **用户画像 `USER.md`** | ❌ 绝不装 | 那是关于"用户是谁"（工号、项目、偏好），导出=泄露隐私 |
| 助手身份 `SOUL.md` | ⚠️ 可选装 | `SOUL.md` 是"助手是谁"，理论上属于角色；但现状它和 Nova 身份绑死，先做成可选 |
| 会话历史 / 对话记录 | ❌ 不装 | 太大且含隐私，角色卡不带记忆流水 |
| 视频素材 / 皮套图片 | ❌ 不装 | 走仓库资源，不进角色包（体积差 3 个数量级） |
| 记忆（长期事实） | ⚠️ v2 再装 | 现在记忆在 SQLite + USER.md，边界还没理清，v1 先不碰 |

**一句话**：v1 的角色包 = 人格 JSON + 两个档位开关，不含任何用户数据。

---

## 二、包格式

```
nova-role-<name>/
  manifest.json        # 元数据：名字/版本/作者/校验/包含哪些文件
  persona-core.json    # 与现有唯一来源同结构，导入后直接覆盖
  prefs.json           # {persona:'sweet', chatter:'normal'} 两个档位
  README.md            # 给人看的：这个角色什么脾气、怎么装
```

- 分发时打成 `.zip`，扩展名用 `.novarole`（本质 zip），避免被当普通压缩包乱改。
- `manifest.json` 必带 `schema:1`、`name`、`version`、`files` 清单和每个文件的 SHA-256——导入时先校验，坏包直接拒。
- 单个文件上限 1MB，整包上限 5MB。角色包不该大，大了就是塞错东西了。

`manifest.json` 样例：

```json
{
  "schema": 1,
  "name": "傲娇小助手",
  "author": "zhao",
  "version": "1.0",
  "desc": "嘴硬心软，爱吐槽",
  "files": {
    "persona-core.json": "sha256:...",
    "prefs.json": "sha256:...",
    "README.md": "sha256:..."
  }
}
```

---

## 三、导入后怎么让三端都生效（核心难点）

现在人格有**三个读取端**，且都是启动时读一次：

| 端 | 读什么 | 何时读 |
|---|---|---|
| 浏览器 `assistant.js` | `persona-core.json` 的 `voice.*` → 覆盖台词 | 页面加载时 `fetch` 一次 |
| 内核 `prompt_builder.py` | `persona-core.json` 的 `prompt_block` → system prompt | 每轮构建 prompt 时读 |
| 外壳 `persona.js` | 自己的 `NOVA_PERSONA` 常量（纯对话路径） | 启动时 |

所以**导入角色包不能只把文件写进去就完事**——浏览器那端不刷新根本不知道换了角色。方案：

### 3.1 单一来源不动，只换文件 + 通知

不要搞"角色包自己一套配置"，那会回到多来源的老路。做法是：

1. 导入时把包里的 `persona-core.json` 覆盖到 `apps/shell/web/assets/persona-core.json`（原子写：临时文件 + rename）。
2. `prefs.json` 的两个档位写进浏览器 localStorage（`nova.assistant.persona` / `nova.assistant.chatter`）——但浏览器端没法由服务端直接写 localStorage。
3. 所以导入接口返回成功后，**前端弹一个「立即切换」按钮**：点了就 `location.reload()`，重开页面时三端自然全部读新文件，档位从包里读出来写进 localStorage。

这样做的代价是导入要刷一次页面——可接受，换来的是架构干净（仍然只有一个来源）。

### 3.2 内核那端不用动

`prompt_builder.py` 每轮都读 `persona-core.json`（不是启动时缓存），所以文件一换，下一轮对话自动用新人设。`persona.js` 的常量是兜底文案，不受影响。

### 3.3 切换时的浏览器逻辑

```js
// 导入成功后：
// 1. localStorage 写档位
// 2. reload —— 三端重新读文件，一致性由"单来源"保证
localStorage.setItem('nova.assistant.persona', prefs.persona);
localStorage.setItem('nova.assistant.chatter', prefs.chatter);
location.reload();
```

---

## 四、接口设计

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/rolepack/export` | 把当前三份配置打成 `.novarole` 下载，文件名带角色名 |
| `POST` | `/api/rolepack/import` | 上传 zip，校验 manifest + SHA-256，校验通过原子覆盖 |
| `GET` | `/api/rolepack/list` | 列出 `~/.nova/rolepacks/` 里已保存的角色（如果做了多角色槽位） |

**导出流程**（简单）：读 `persona-core.json` + 从浏览器传来的档位（前端把档位一起 POST 过来，因为服务端不知道 localStorage）→ 打包 → 下载。

**导入流程**（要严）：

```
上传 zip
  → 解压到临时目录（防路径穿越：拒绝 ../ 和绝对路径）
  → 读 manifest.json，校验 schema 和 files 清单
  → 逐文件算 SHA-256，对不上就拒
  → 检查没有 USER.md / 会话记录等违禁文件
  → 原子覆盖 persona-core.json（临时文件 + rename）
  → 返回 {ok:true, name, prefs}
  → 前端写 localStorage + reload
```

关键点：**先全校验，后写入**。绝不能校验到一半就覆盖了半成品配置，那会把人格搞坏。

---

## 五、v1 做什么，v2 做什么

**v1（本次设计，约半天）**
- 导出当前角色为 `.novarole`（人格 + 档位）
- 导入角色包，校验后覆盖，前端 reload 生效
- 菜单加一项「角色卡：导出 / 导入」
- 导入前自动备份当前 `persona-core.json` 到 `persona-core.json.bak`，坏了能退回去

**v2（等边界理清再做）**
- 多角色槽位：`~/.nova/rolepacks/` 存多个包，菜单一键切换不用来回导
- 可选带 `SOUL.md`（助手身份）
- 长期记忆的导入导出（要先解决"哪些记忆属于角色、哪些属于用户"）
- 角色卡市场/分享链接（社区玩法）

---

## 六、风险与取舍

| 风险 | 处理 |
|---|---|
| 导入坏包把人格搞坏 | 校验 + 自动备份 `.bak` + 原子写；失败不影响现有文件 |
| 恶意包塞脚本 | manifest 白名单只认 3 个文件，其他一律拒；不执行任何包内代码 |
| 路径穿越写系统文件 | 解压时拒绝 `..`、绝对路径、符号链接 |
| 用户隐私泄露 | `USER.md` / 会话记录列为违禁文件，导入导出都拦 |
| 导入后浏览器没换 | 强制 reload；不搞热更新（热更新要动三端缓存，得不偿失） |
| 跟"人格单一来源"冲突 | 不冲突——角色包只是**换掉那个唯一来源文件**，不新增第二来源 |

---

## 七、验收清单

- [ ] 导出：下载得到 `.novarole`，解开后 4 个文件齐全、SHA-256 对得上
- [ ] 导入正常包：三端生效——浏览器台词变了（控制台 `__novaVoiceApplied` 无 skipped）、内核下一轮 system prompt 用了新人设
- [ ] 导入坏包（改一个字节）：拒绝，现有 `persona-core.json` 不变
- [ ] 导入含 `USER.md` 的包：拒绝
- [ ] 导入含 `../` 路径的包：拒绝
- [ ] 导入前自动备份：`.bak` 存在且内容是旧配置
- [ ] 换角色后主对话问「你是谁」，回答按新人设（不再说"我是 DeepSeek"）
