# 助手临场感：从「自娱自乐」到「和对话对象联动」

> 状态：设计稿（未实现）
> 涉及：`apps/shell/web/js/ws.js`、`assistant.js`、`views/chat.js`、可选 `kernel/nova_kernel/core/agent_loop.py`
> 素材：`apps/shell/web/assets/assistant/*.webp`

---

## 0. 一句话

现在她是一个**独立的动画**，靠自己的定时器随机播动作；要变成**对话的一部分**，
需要一条总线把对话事件送给她，再给一套「事件 → 动作」的映射。
动作数量是次要的，**映射准不准才是决定像不像活人的关键**。

---

## 1. 现状（代码事实）

| 事实 | 位置 | 后果 |
|---|---|---|
| `busy` 只表示「她自己正在说话」 | `assistant.js:92` | 不知道 Nova 在干活 |
| `canIdle()` 只看陪伴/菜单/away | `assistant.js:175` | Nova 报错刷屏时她照样伸懒腰 |
| 待机动作纯随机（权重表 `IDLE_ACTS` / `actsOf()`） | `assistant.js` | 台词与对话内容零关系 |
| `ws.js` 495 行，**零 `dispatchEvent`** | `ws.js` | 对话事件根本不外流 |
| `chat.js` 只有 3 个 CustomEvent | `chat.js` | 仅陪画笔尖（`nova-assistant-draw-*`）|

结论：两侧都没有接口，联动是**从零搭桥**，不是改参数。

已具备的、可复用的能力：

- 真动作素材 10 条（stretch / doze / wave / think / happy / pat / angry / shy / spin / fist），
  统一身高 486px、宽自适应、37~54 帧、透明动态 WebP
- 性格系统 4 档（sweet / brat / chuni / lazy），各有动作池与台词池
- `setMood()` 八态、`playAct()` 播素材、`speak()` 说话
- 陪画的跨模块事件范式已经跑通，可直接照抄

---

## 2. 三层联动架构

### L0 · 状态感知（必做，0 新素材）

在 `ws.js` 各分支末尾抛事件：

```js
const fire = (kind, extra) => window.dispatchEvent(
  new CustomEvent('nova-chat', { detail: { kind, convId: state.currentConv, ...extra } })
);
```

| ws 事件 | 抛什么 | 她的反应 |
|---|---|---|
| `start` | `{kind:'start'}` | 收起待机动作、转向对话区、站直 |
| `thinking`（>4s） | `{kind:'thinking', secs}` | `think` 素材 + 气泡「让我想想…」 |
| `delta` | `{kind:'delta', text}` | 进 `na-talking` 跟读嘴型，身体微前倾 |
| `tool_call` | `{kind:'tool', tool:name}` | **敲键盘**（待新素材）/ 气泡「等一下，我查查」 |
| `error` | `{kind:'error', text}` | `angry` 或 `facepalm`，气泡「糟了」 |
| `done` | `{kind:'done', rc}` | `happy`（rc=0）/ `shy`（rc≠0），气泡「搞定～」 |
| `notify` | `{kind:'notify'}` | `wave` 招手 |

**硬规则：`running === true` 期间冻结一切待机小动作。**
这一条单独做完，观感就是两回事——她不会在 Nova 干活时自己玩。
实现上就是 `canIdle()` 多加一个 `!chatRunning`，以及 `start` 时 `clearAct()`。

### L1 · 内容联动（可选，0 新素材）

只看状态仍然像条件反射。再加一层内容判断：

```js
// delta 里滚动匹配，命中冷却 8 秒，避免同一类反复触发
const CUES = [
  { re: /报错|失败|Error|Exception|不能用|坏了/i, act:'angry',   say:'诶…出问题了。' },
  { re: /完成|搞定|通过了|已修复|✅/,              act:'happy',   say:'过了过了！' },
  { re: /画|渲染|截图|看看这张/,                   act:'lean',    say:'我看看。' },
  { re: /等一下|正在|稍等/,                        act:'think',   say:null },
];
```

反方向（她影响对话）**默认不开**：把她的话塞进对话上下文会让 Nova 分心，
且容易死循环（Nova 回应她 → 她再反应 → …）。要做也必须限频并标记来源。

### L2 · 模型驱动（最彻底，改协议）

L0/L1 的映射永远是前端写死的规则表。真正的人格化是**让模型决定**：

- 内核每轮结束（或每若干 token）追加字段 `assistant_act: "facepalm"` / `assistant_mood: "smug"`
- 前端收到就执行，不再猜
- prompt 里写清「你现在旁边的这个小人会照你的指令做动作，只在情绪转折时给一次，别每句都给」

好处：Nova 说「这破 bug 我找了 20 分钟」时她知道该无语，而不是随机伸懒腰。
代价：改 `agent_loop.py` 返回结构 + 前端协议 + prompt，风险面最大。

**建议顺序：L0 先上 → 观察一周 → 再决定 L1/L2。**
L2 的价值只有在 L0 的通道稳定后才谈得上。

---

## 3. 「能做任何动作」现实吗

先说结论：**字面意义的「任何动作」做不到；「看起来任何动作」完全现实，
但正确形态不是「更多视频」，是「分层骨骼 + 少量视频」混合。**

三个约束只能同时满足两个：零延迟、动作无限、保住 2D 立绘风格。

### 路线对比

| 路线 | 覆盖 | 上限 | 代价 | 判断 |
|---|---|---|---|---|
| **A 预生成视频库**（现在这条） | 枚举 | 动作数 = 库里条数 | 每条 5s / 0.5MB；50 条约 25MB，懒加载可接受 | 走，但只是「大动作」层 |
| **B 分层骨骼**（Live2D / DragonBones / Spine） | **连续空间** | 头/眼/嘴/躯干/手臂任意组合，近乎无限 | 美术要重出**分部件图**；技术接 runtime | **这才是「任何动作」的正确形态** |
| **C 实时生成**（i2v on demand） | 真无限 | — | 每次 30~60s + 抠图 | 不可行，除非预生成缓存（= 回到 A）|

### 为什么 B 是对的方向

- Live2D 的行业地位就是干这个的：呼吸、眨眼、视线跟随、点头、耸肩、摊手、
  嘴型同步，全是参数插值，**不需要新素材**，组合空间近似无限。
- 你这套半写实动漫立绘很适合 Live2D，形变幅度小、边缘干净。
- **但 Live2D 做不了大动作**：军体拳、砸东西、转圈，形变太大必须靠视频素材。
- 所以终局是 **B 做常态 + A 做大动作**——VTuber 就是这么干的，不是二选一。

### 更关键的一点：动作数量不是瓶颈

现在 10 条素材，问题是**她随机播**。给她 100 条，还是随机播，还是抽奖。

> 10 条对得上场景 > 100 条随机播。

「生气」这个动作，随机抽到就是装饰；Nova 报错时她皱眉才是活的。
所以 L0 的价值高于素材扩充，**先接总线，再堆素材**。

---

## 4. 素材生产规范（家里台式机照此执行）

### 4.1 首帧

参考图：`apps/shell/web/assets/assistant/ref/pose-stand.png`（768×1152，纯品红底）
**所有动作必须用同一张首帧**，否则脸会漂。

### 4.2 Prompt 模板

```
Fixed static camera, absolutely no camera movement, no zoom, no pan, no lighting change.
The anime girl stands on a flat magenta background and {动作描述}.
Only her {部位} move. Background stays a perfectly flat magenta the whole time,
no shadow appears, no extra limbs, no face morphing, natural smooth motion,
the whole body always stays fully inside the frame,
and she returns to exactly the same standing pose as the first frame.
```

三条必须保留，删了必翻车：

1. `Fixed static camera...no zoom` — 否则镜头会推拉，抠图后人物大小跳变
2. `returns to exactly the same standing pose as the first frame` — 否则接不上循环
3. `whole body always stays fully inside the frame` — 否则手/脚出画被裁

### 4.3 今晚建议生成的 6 条（按联动价值排序）

| 优先级 | 名字 | 动作描述（填进模板） | 用在哪 | 为什么值 |
|---|---|---|---|---|
| 1 | `type` | sits slightly forward and types on an invisible keyboard with both hands, fingers moving fast | `tool_call` 时 | Nova 调工具时她在旁边敲键盘，联动感最强 |
| 2 | `facepalm` | raises one hand and covers her face, shaking her head slowly | Nova 报错 / 犯蠢 | 金句场景，几乎每条失败对话都用得上 |
| 3 | `nod` | nods her head twice with a small smile | `done` 确认 | 最基础的正反馈 |
| 4 | `shrug` | shrugs both shoulders with palms up, tilting her head | 「不知道 / 没办法」 | 覆盖大量模糊回答 |
| 5 | `lean` | leans forward toward the camera, peering closely as if reading a screen | 看代码 / 画图 | 配 L1 的「我看看」 |
| 6 | `deny` | shakes her head left and right firmly | 提醒 / 不同意 | 配「这样不行」 |

前两条做出来，L0 就有完整闭环了。

### 4.4 后处理（已验证，逐字可用）

```bash
# 1) 采样背景色（每条视频都先采，不同批次品红值会飘）
ffmpeg -ss 2.0 -i in.mp4 -frames:v 1 shot_%03d.png
ffmpeg -v error -i shot_001.png -vf "crop=1:1:600:60" -pix_fmt rgb24 -f rawvideo - | od -An -tu1

# 2) 抠图 + 去品红边 + 压成动画 WebP
#    DB: 盖住左上/右下白色水印（坐标按 768x1152 定，换分辨率要重算）
#    GQ: 只对半透明像素去品红，别用 despill（会把深蓝战斗服染紫）
DB="drawbox=x=0:y=0:w=150:h=82:color=0xF83FF6:t=fill,drawbox=x=650:y=1064:w=118:h=88:color=0xF83FF6:t=fill"
GQ="geq=r='if(lt(alpha(X,Y),210),min(r(X,Y),g(X,Y)+12),r(X,Y))':g='g(X,Y)':b='if(lt(alpha(X,Y),210),min(b(X,Y),g(X,Y)+12),b(X,Y))':a='alpha(X,Y)'"
ffmpeg -y -i in.mp4 \
  -vf "$DB,colorkey=0xF83FF6:0.13:0.03,fps=10,scale=-1:486:flags=lanczos,format=rgba,$GQ" \
  -c:v libwebp_anim -q:v 70 -loop 0 -compression_level 6 out.webp

# 3) 自检
python3 -c "from PIL import Image; im=Image.open('out.webp'); print(im.size, im.n_frames)"
```

**关键规格**：统一 `scale=-1:486`（身高 486px，宽自适应），别用固定宽高裁剪——
不同动作宽高比不同（站姿 0.39 / 张开双臂 0.71），统一裁剪框会一半像素是透明留白。

### 4.5 质检清单

- [ ] `ffmpeg` 抽首帧和末帧，PSNR 比对 > 25dB（能接上循环）
- [ ] 放在深色底上看边缘，有无品红描边
- [ ] 头发丝有没有被抠秃（`colorkey` 调太狠就会）
- [ ] 手脚有没有出画
- [ ] 帧数 35~55、体积 < 800KB

**避坑**：VP9 透明 WebM 走不通（ffmpeg 9.x 会把 `yuva420p` 降成 `yuv420p`），
必须 `libwebp_anim`；`morpho erode` 收缩边缘会把头发和腿削掉，别用。

---

## 5. 接口协议草案

```js
// ws.js —— 一条总线，所有对话事件都往外抛
window.dispatchEvent(new CustomEvent('nova-chat', {
  detail: { kind: 'start'|'thinking'|'delta'|'tool'|'error'|'done', convId, text?, secs?, tool?, rc? }
}));

// assistant.js —— 只订阅，不反向侵入
let chatRunning = false;
window.addEventListener('nova-chat', e => {
  const { kind, text } = e.detail;
  if (kind === 'start')   { chatRunning = true;  clearAct(); turnTo('chat'); }
  if (kind === 'thinking'){ if (e.detail.secs >= 4) playAct('think', 3600); }
  if (kind === 'delta')   { chatRunning = true;  faceChat(); }
  if (kind === 'tool')    { playAct('type', 4000); }
  if (kind === 'error')   { playAct('facepalm', 3000); }
  if (kind === 'done')    { chatRunning = false; playAct(e.detail.rc === 0 ? 'happy' : 'shy', 3600); resumeIdle(); }
});

function canIdle(){ return !!root && !chatGhost && !busy && !menuOpen && !chatRunning && !isAway(); }
```

要点：

- **单向**：ws → assistant，assistant 不回写对话状态，避免环形依赖
- **降级**：素材没加载完就跳过动作、只说话（`ready` 集合已有，直接复用）
- **防刷**：同一 kind 冷却 3~8 秒，`error` 连续出现只反应一次
- **多会话**：`convId !== state.currentConv` 的事件一律忽略（ws 里已有这个判断，照抄）

---

## 6. 分阶段落地

| 阶段 | 内容 | 新素材 | 预估 |
|---|---|---|---|
| P1 | 总线 + `running` 冻结待机 + done/error/thinking 三个反应 | 0 | 1~2h |
| P2 | `tool_call` → 敲键盘、`delta` → 跟读嘴型 | `type` | 0.5h（素材就位后）|
| P3 | L1 关键词联动（CUES 表） | 0 | 1h |
| P4 | 评估 L2（内核返回 `assistant_act`） | 0 | 半天，风险高 |
| P5 | 评估 Live2D 迁移（分部件重出美术） | 重做美术 | 数天，另立项 |

P1 是地基，做完再谈其它。
