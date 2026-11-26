# 助手临场感：从「自娱自乐」到「和对话对象联动」

> 状态：L0 全闭环已落地（2026-11-25 深夜）——`ws.js` 总线 + `assistant.js` 订阅 + **三个联动动作 `type`/`facepalm`/`lean` 全部上线**；
> **P4 轻量形变层已落地**（`assistant_rig.js`，WebGL 网格形变，非真 Live2D）；
> **三个夸张大动作已上线**（`dodge` 蹲 / `smash` 手劈 / `blast` 穿越冲刺 + `assistant_fx.js` 粒子特效）；
> L1 / L2 与真 Live2D（Cubism）未实现
> **程序化玩法/特效大扩充已上线（2026-11-26）**：`assistant_games.js`（13 玩法）+ `assistant_fx.js` 扩到 18 种粒子特效，
> 零素材、纯 DOM/Canvas 形变，双击/右键菜单「玩点花样」入口，待机随机触发。
> 涉及：`apps/shell/web/js/ws.js`、`assistant.js`、`assistant_rig.js`、`assistant_fx.js`、`views/chat.js`、`web/css/assistant.css`、可选 `kernel/nova_kernel/core/agent_loop.py`
> 素材：`apps/shell/web/assets/assistant/*.webp`、`rig_master.webp`（形变层母版 43KB）
> 对照日期：2026-11-26 00:55。行号一律按**符号名**查，别照抄数字，加过功能就会漂。
>
> **P4 落地说明（2026-11-26）**：用户要求「零参与 + 最好效果」，真 Live2D 必须人工 PS 切图 +
> Cubism 拉网格，无法全自动。折中方案：`assistant_rig.js` 用原生 WebGL1 把整张立绘铺到
> 32×48 三角网格，在顶点着色器按身体分区权重做参数形变（呼吸/点头/歪头/摇摆/弹跳/发摆），
> 零切图、零素材流量、随时可打断。**取舍**：脸只做小幅刚体位移不拉伸（不撕裂），
> 但眨眼/嘴型这类需精细分区的动作做不了（片元采样会留白洞，实测否决），留给将来真 Live2D。

---

## 0. 一句话

现在她是一个**独立的动画**，靠自己的定时器随机播动作；要变成**对话的一部分**，
需要一条总线把对话事件送给她，再给一套「事件 → 动作」的映射。
动作数量是次要的，**映射准不准才是决定像不像活人的关键**。

**技术路线（已定）**：Live2D 2D 分层接管常态动作，视频素材负责大动作，**3D 不做**。
理由在 3.2。

---

## 1. 现状（代码事实）

| 事实 | 位置 | 后果 |
|---|---|---|
| `busy` 只表示「她自己正在说话」 | `assistant.js` 的 `let busy` | 不知道 Nova 在干活 |
| `canIdle()` 只看陪伴/菜单/away | `assistant.js` 的 `canIdle()` | Nova 干活时她照样伸懒腰 → 已加 `!runOn` 冻结 |
| 待机动作纯随机（性格动作池 `actsOf()`） | `assistant.js` | 台词与对话内容零关系 |
| `ws.js` 原本**零 `dispatchEvent`** | `ws.js`（510 行） | 对话事件不外流 → 2026-11-25 已补进度总线（见 L0）|
| `chat.js` 只有 3 个 CustomEvent | `chat.js` | 仅陪画笔尖（`nova-assistant-draw-*`）|

结论（2026-11-25 前的状态）：两侧都没有接口，联动是从零搭桥，不是改参数。L0 总线已补上，L1/L2 仍是空的。

已具备的、可复用的能力（2026-11-25 22:40 实测，尺寸与体积为真实值）：

- 真动作素材 10 条（stretch / doze / wave / think / happy / pat / angry / shy / spin / fist），
  统一身高 486px、宽自适应（197~343px）、37~54 帧、透明动态 WebP，**合计 5.2MB**
- `idle.webp` 是**静态单帧**（205×486 / 20KB）：首屏只拉它，其余动作由 `lazyPreload()`
  在空闲时逐个预热 —— 这条别退回去，退回去就是首屏硬拉 5MB
- `paint-loop.webp` 仍是**旧规格**（104×150 / 52 帧），只给陪画小人用，
  不属于 486px 体系，别当成漏改的遗留物删掉
- 性格系统 4 档（sweet / brat / chuni / lazy），各有动作池与台词池
- `setMood()` 八态、`playAct()` 播素材、`speak()` 说话
- 陪画的跨模块事件范式已经跑通，可直接照抄

---

## 2. 三层联动架构

### L0 · 状态感知（已落地，0 新素材）

`ws.js` 里加了一个 5 行的 `bus()`，在五个分支末尾抛 `CustomEvent`：

```js
function bus(name, detail){
  window.dispatchEvent(new CustomEvent('nova-assistant-'+name, {detail: detail||{}}));
}
```

事件名沿用陪画那套 `nova-assistant-*` 前缀，别再造第二套命名。

| ws 分支 | 事件 | detail | 她的反应 |
|---|---|---|---|
| `start`（非外部 run） | `run-start` | `{convId,mode,model}` | 停待机动作、`mood-think`、头顶点打「运行中」波纹 |
| `thinking` | `thinking` | `{seconds,chars,waiting}` | 没在说话时把眼神拉回「在想」 |
| `tool_call` | `tool-call` | `{tool,status,error}` | 计数；≥3 次且跑了 >10s 说一句「动手了」 |
| `error` | `run-error` | `{text}` | `mood-error`；跑够 3s 才开口，失败只报一次 |
| `done` | `run-done` | `{convId,rc,elapsed,mode}` | `rc>0`→error / 否则 happy；跑够 8s 才说「跑完了」 |
| `resume_done` 补不齐 | `run-error` | — | 同上（连接中断也算失败） |

外部 run（微信通道 / 别的标签页）在 `isForeignRun` 那一层就 return 了，不会误触发。

订阅侧（`assistant.js`）：

- `runOn` 为真时 `canIdle()` 直接返回 false —— **`running` 期间冻结一切待机小动作**，
  起跑时还顺手 `clearAct()` 并清掉已排队的下一个动作。这一条单独做完，观感就是两回事。
- 说话有节流：同一轮两次开口至少隔 8 秒，失败只报一次，长跑陪伴只在 45s / 2min 各给一句。
  她的存在感在于「对得上」，不在于「一直在响」。
- 台词走人格单一来源：`persona-core.json` 的 `voice.idle.runWork/runLong/runDone/runFail`
  与 `voice.persona.<档位>.done/fail`，改语气等于改人格，四档性格各有各的收尾话。
- 轮询 `tick()` 降级成兜底对账（事件漏了 / 重连补发也能把状态拉回来），不再负责说话。

验收钩子（都不用真发消息）：

```text
?narun=start     起跑态：mood-think + na-busy + 点上的波纹
?narun=tools     工具堆起来 → 「动手了，等会。」
?narun=done      跑完 → 「跑完了，你看看。」（把起始时间往前推 12s 才触发台词）
?narun=fail      失败 → 红点 + 「没跑通，我在这儿陪你查。」
novaAssistant.run() / .runDone(1)    控制台直接演一遍
```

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

## 3. 「能做任何动作」怎么实现

### 3.0 结论

**任意动作 = 动作必须是「算」出来的，不能是「预存」的。** 要算，就必须有一个
可被驱动的变形结构，也就是「模型」。所以真正的问题从来不是「要不要模型」，
而是「**2D 分层模型，还是 3D 网格模型**」。

本项目选择：**Live2D 2D 分层接管常态动作，视频素材负责大动作，3D 不碰。**

> **2026-11-26 更新**：真 Live2D 需要人工切图+拉网格（用户零参与做不到），
> 先落了 `assistant_rig.js` WebGL 网格形变作为「轻量 P4」——同样接管常态动作、
> 同样视频管大动作，只是形变精度低于 Cubism（无眨眼/嘴型）。真 Live2D 仍是将来的天花板。

一句补充：字面意义的「任意动作 + 零延迟 + 保住立绘风格」三者不可兼得，
任何方案都是在这三者之间取舍——下面的对比就是在不同取舍间选。

### 3.1 路线对比

| 路线 | 动作来源 | 上限 | 代价 | 结论 |
|---|---|---|---|---|
| **A 预生成视频库**（现在这条） | 库里预存 | 枚举，没存的做不出 | 每条 0.5MB；50 条约 25MB | 保留，只做「大动作」层 |
| **B 2D 分层骨骼**（Live2D / DragonBones / Spine） | 参数插值 | 头/眼/嘴/躯干/手臂任意组合，近乎无限 | 切分部件 + 拉网格，**1 天内** | **主线，管常态** |
| **C 3D 网格 + 骨骼** | 骨骼动画 | 真·任意，含任意角度 | 建模+绑骨+蒙皮+卡通着色，**数天到一周** | **排除**，见 3.2 |
| **D 实时生成**（i2v on demand） | AI 现生成 | 理论无限 | 每次 30~60s + 抠图，脸会漂 | 不可行 |

### 3.2 为什么排除 3D（硬件够也不做）

硬件够用 ≠ 应该做。三条否决理由，按严重程度：

1. **脸一定会走形。** 这个角色最值钱的就是那张脸——半写实动漫风、青色透明面罩、
   细致发丝。转 3D 之后：发丝必成片状、面罩的透明质感大概率丢失、
   发光缝线变贴图一动就穿模。**3D 的脸是「重建」出来的，Live2D 的脸「就是原图」。**
2. **对一个桌面助手是过度设计。** 3D 独有的能力是「任意角度旋转」和「大动作自己算」。
   但桌面小人永远正面朝用户，不需要转 360°；大动作已有视频素材覆盖。
3. **成本差 10 倍。**

| | Live2D（2D 分层） | 3D |
|---|---|---|
| 要做的事 | PS 切十几块 + 拉网格 | 建模 + 绑骨 + 蒙皮 + 重画贴图 + 调 toon shader |
| 工时 | 1 天内 | 数天到一周 |
| 脸会不会变 | **不会** | **一定变** |
| 硬件 | 不需要显卡 | 需要独显 |

**如果仍然想验证 3D**：只做一件事——用 Hunyuan3D-2mini 把
`assets/assistant/ref/pose-stand.png` 转一次，**10 分钟出结果**，看脸认不认得出。
认不出就立刻判死刑，不要投入一晚上。

### 3.3 Live2D 落地要点

**切图清单**（PS 里按此分层，每层留 20% 重叠便于形变）：

```
身体层    torso（躯干+服装）
头部层    head（后发 / 头 / 脸 / 前发 / 呆毛）
五官层    eyebrow-l/r、eye-l/r（眼白+瞳+高光分开）、mouth（开合 3 形）
手臂层    arm-l/r-upper、arm-l/r-lower、hand-l/r
腿脚层    leg-l/r、shoe-l/r
配件层    visor（青色面罩，独立层才能做透明度变化）、emblem
```

**runtime 选型**：

| 方案 | 费用 | 判断 |
|---|---|---|
| `pixi-live2d-display` + Cubism SDK | 年营收 1000 万日元以下免费 | **首选**，生态最全 |
| DragonBones | 免费开源 | 官方已停维护，仅社区分支，不选新项目 |
| Spine | $69/年起 | 要付费，且更偏游戏 |

**与视频素材的交接规则**（避免两套系统打架）：

- Live2D 负责：idle 呼吸、眨眼、视线跟随、点头/摇头、耸肩、说话嘴型
- 视频素材负责：军体拳、砸东西、转圈、敲键盘、捂脸、伸懒腰
- 切换时先淡出 Live2D canvas、再淡入 `<img>`，两者**不同时可见**，
  否则比例/光影不一致会穿帮

### 3.4 动作数量不是瓶颈，映射才是

现在库里 10 条真动作（还在扩），问题是**她随机播**。给她 100 条，还是随机播，还是抽奖。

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

### 4.3 下一批要生成的动作（只做 3 条，别全做）

> 状态（2026-11-25 23:50 核对）：**三条已全部落地** —— `type` / `facepalm` 是白底 floodFill 管线的透明动态 WebP（`assets/assistant/type.webp` 452KB、`facepalm.webp` 468KB，37 帧 / 486px 高，和现有 10 条同规格）；`lean` **不用视频**，改纯 CSS 推近（`.na-root.act-lean .na-avatar img` + `@keyframes na-lean-in`）。L0 闭环补齐：总线通了，工具调用/报错/俯身各有动作可播。
>
> ⚠ **实测踩坑（重要）**：品红底母版做 MiniMaxH3 I2V 会把人物脑补进整个室内房间 + 推成半身特写（`type`/`facepalm` 两版全废），`lean` 的「凑近」更是被理解成镜头推近 → 近景脚出画、floodFill 抠图破碎。最终结论见 4.4：**I2V 一律走白底母版 + 「纯白色背景」锚定**；透视类动作（凑近/推近）用 CSS，不用视频。

先分清哪些**该用视频做**、哪些**将来会被 Live2D 取代**，别白干：

| 优先级 | 名字 | 动作描述（填进模板） | 用在哪 | 落地方式（2026-11-25 实锤） |
|---|---|---|---|---|
| 1 | `type` | 双手抬到胸前，十指快速一屈一伸交替活动，头微低看着手前方 | `tool_call` 时 | ✅ **视频**，白底 I2V + floodFill。源提示词绝不能写「键盘/打字」，否则脑补出房间 |
| 2 | `facepalm` | 抬手捂脸，慢慢左右摇头，肩膀垮一下，再放下手 | Nova 报错 / 犯蠢 | ✅ **视频**，白底 I2V + floodFill。手遮脸必须视频 |
| 3 | `lean` | 俯身凑近看 | 看代码 / 画图 | ✅ **改 CSS**（`.act-lean` 推近），视频版两次跑偏（推镜头→抠图碎），放弃 |
| 4 | `nod` | nods her head twice with a small smile | `done` 确认 | 可跳过，Live2D 点头更灵活（能停在任意角度） |
| 5 | `shrug` | shrugs both shoulders with palms up, tilting her head | 「不知道 / 没办法」 | 可跳过，Live2D 耸肩更好 |
| 6 | `deny` | shakes her head left and right firmly | 提醒 / 不同意 | 可跳过，同 `nod` |

**前 3 条已做完**，`nod` / `shrug` / `deny` 这类「小幅、可中断」的动作
交给 Live2D 更划算——视频版只能整段播完，不能摇一半被人打断就停。

前两条做出来，L0 的闭环就完整了 —— 2026-11-25 深夜已做完（见上表落地方式）。

### 4.4 后处理（已验证，逐字可用）

> **⚠ 品红 colorkey 管线已实测否决（2026-11-25 23:50），别再走它。**
> 当天 18:16 补的「品红底母版 + ffmpeg colorkey」规范，当晚实跑翻车：
> MiniMaxH3 见到品红底就脑补室内场景 + 推镜特写（type/facepalm 两版全废），
> 不是后处理的问题，是 I2V 首帧就跑偏。最终 13 条素材（原 10 + 新 type/facepalm）
> **全部走同一套「白底 + PIL floodFill」管线**（`final_build.py` / `build_w3.py` 的 `frame_alpha()`）。
> 下面这套品红命令仅作历史留存，**不要再用于新动作**；透视类动作用 CSS（见 4.3 的 lean）。
> 两者产物能共存（同首帧、同 486px），但**同一条动作别一半用一套** ——
> 去边算法不同，边缘处理不一样，拼起来能看出接缝。
> ~~下一批动作（4.3 的 `type` / `facepalm` / `lean`）统一走本节这套。~~
> **已否决**：实测证明品红 I2V 必跑偏，新动作同样走白底 floodFill（`build_w3.py`），lean 走 CSS。

> **⚠⚠ 2026-11-26 更新：floodFill 对「大动作」也会碎，别再盲用。**
> 夸张动作（dodge 蹲下 / smash 挥臂 / blast 前冲）的中间帧，人物白色护甲与白底之间的
> 深色描边会被 AI 画断 → floodFill 从边缘连通进来把护甲整块吃掉 → 人物碎成黑影
> （实测透明率飙到 95%+，只剩几块白渣）。试过三种 floodFill 变体全废：
> ① 原阈值 240 → 碎；② 宽松阈值 195 → 啃掉头发；③ 时序 mask 传播 → 留大白块。
> **最终解法：局部方差法**（`build_drama_v3.py` 的 `variance_alpha()`）——
> 背景是纯色（5×5 局部标准差<4.5 且亮度>243），人物含纹理/描边/明暗（方差高）→
> 不依赖连通性，护甲描边断了也能保住。实测三类大动作透明率 63~73%（正常），完整清晰。
> **规则**：小动作（站姿幅度）继续用 floodFill；大幅形变动作一律用方差法。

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
| P1 | 总线 + `running` 冻结待机 + done/error/thinking 三个反应 | 0 | ✅ 2026-11-25 已落地 |
| P2 | `tool_call` → 敲键盘、报错 → 捂脸、画图 → 凑近 | `type`/`facepalm`（lean 走 CSS）| ✅ 2026-11-25 深夜已落地 |
| P3 | L1 关键词联动（CUES 表） | 0 | 1h |
| P4a | ~~轻量形变层~~ **已落地**（2026-11-26）：`assistant_rig.js` WebGL 网格形变，接管呼吸/点头/歪头/摇摆/弹跳/发摆 | 0（整图铺网格） | ✅ 已上线 `fd1f160` |
| P4b | 真 Live2D：PS 切图 → Cubism 拉网格 → `pixi-live2d-display`，补眨眼/视线/嘴型 | 切图（人工） | 1 天，独立排期，需用户参与 |
| P5 | ✅ 夸张大动作（2026-11-26 `e8ccfb9`）：dodge/smash/blast + 粒子特效层 | I2V+方差法抠图 | 已上线 |
| P5 | 评估 L2（内核返回 `assistant_act`） | 0 | 半天，风险高 |

**顺序上的判断**：P1 是地基，必须先做——总线不通，给再多素材、上 Live2D 也一样是自娱自乐。
P4a（轻量形变）已上线、零素材零参与；P4b（真 Live2D）价值最高但要人工切图拉网格，
可以等观感验收确实需要眨眼/嘴型时再启动。
**3D 不进路线图**（理由见 3.2）。


---

## 7. 程序化玩法 + 扩展特效（2026-11-26 上线）

### 7.1 为什么走程序化，不再生成视频
用户要求「动作太少」，且明确「不参与、要最好」。视频素材（MiniMaxH3 I2V）每条要跑批 +
方差法抠图，一条几分钟、还可能脑补场景跑偏（见 4.3 踩坑）。常态/互动动作改用**零素材的程序化实现**：
形变层（`assistant_rig.js`）+ 粒子层（`assistant_fx.js`）+ DOM 道具（`assistant_games.js`）三件套叠加，
零下载、随时可打断、想加多少加多少。视频素材保留给 3 个大场面（dodge/smash/blast）。

### 7.2 粒子特效 `assistant_fx.js`（18 种）
原 3 种（smash/blast/dodge）+ 新增 15 种：
`heart` 爱心 / `star` 星星 / `sparkle` 闪光 / `petal` 花瓣 / `confetti` 彩带 /
`snow` 飘雪 / `bubble` 泡泡 / `note` 音符 / `anger` 怒气十字 / `sweat` 汗滴 /
`tear` 泪滴 / `money` 金币 / `clover` 四叶草 / `rainbow` 彩虹 / `firework` 烟花。
统一 `createFx(canvas).play(name)` 接口，`.list` 返回全部名字；`.stop()` 立即清场。
控制台验收：`novaAssistant.fx().play('heart')`、`novaAssistant.fxList()`。

### 7.3 程序化玩法 `assistant_games.js`（13 种）
| 玩法 | 效果 | 触发的特效 |
|---|---|---|
| `rps` 猜拳 | DOM 出手 + 随机石头/剪刀/布 | star |
| `dice` 掷骰子 | 九宫格点阵 1~6 点 + 翻滚动画 | star/firework |
| `coin` 抛硬币 | 正/反面翻转动画 | money |
| `dance` 跳舞 | 身体摇摆律动 | note + star |
| `sing` 唱歌 | 点头打拍 + 音符 | note |
| `heart` 比心 | 歪头卖萌 | heart×2 |
| `yawn` 打哈欠 | 拉伸 + Zzz 飘字 | bubble |
| `shake` 甩头 | 快速摇头 + 碎发 | anger |
| `angry` 生气 | 跺脚 + 怒气 | anger |
| `coquette` 撒娇 | 歪头摇摆 | petal + heart |
| `salute` 敬礼 | 点头敬礼 | sparkle |
| `think` 思考 | 托腮 + 问号卡 | bubble |
| `cheer` 庆祝 | 连蹦 + 撒花 | confetti + firework |

自带 CSS 注入（`naGamesCss`），道具浮层 `.na-prop` 定位到头像上方，切换玩法先清旧层。
形变通过 `window.__naRig.pulse()` 打脉冲，粒子通过 `window.__naFx.play()`，失败各自 try/catch 降级。
控制台验收：`novaAssistant.games().play('dice')`、`novaAssistant.games().list`。

### 7.4 接入点（都在 `assistant.js`，按符号名查）
- `build()`：`import('./assistant_games.js')` → `window.__naGames`；特效 import 里补 `fxList` 兜底
- `buildMenu()`：加「玩点花样 🎲」按钮（`data-act="play"`）
- `openPlayMenu()`：二级菜单，读 `__naGames.list`，两列网格（样式在 `web/css/assistant.css` 末尾 `.na-playmenu`）
- `scheduleAct()`：待机时 22% 概率触发一个玩法（yawn/heart/shake/sing/coquette/think/dance），和视频动作穿插
- `window.novaAssistant`：新增 `games()` / `fxList()`；调试 URL 加 `?napl=<玩法名>` 直接演
- 加载失败一律 `catch` 只打日志，绝不影响原有助手功能

### 7.5 验收（2026-11-26 云上 CDP headless 实测）
- 接口就位：`novaAssistant` / `fx` / `games` 全 true，18 特效 + 13 玩法全部列出
- 特效：逐个 play 后读 `naFx` 画布 alpha 像素，18 种全部 >0（heart 1029 / petal 474 / snow 1006 / rainbow 5570 …）
- 玩法：dice 出「掷出 N 点」道具+气泡、rps 出手卡、dance 触发 `na-dance` 类、气泡逐字吐
- 二级菜单：13 个玩法按钮正常打开
- **控制台 0 报错**

> 备注：`snow`/`petal` 粒子从画面顶部飘入，入场需 ~1s；实测按 1.5s 采样。snow 初始 y 已调进画面内保证即时反馈。

## 8. 皮套 v2：六层 + 肘关节（2026-11-26）

### 8.1 为什么拆肘
v1 四条臂是「一整段绕肩转」，抬臂时整段手臂作为一根棍子摆动。
v2 把每条手臂拆成两段：

| 层 | 内容 | 支点 |
|---|---|---|
| `base` | 躯干 + 腿 + 长发，只挖掉前臂区域 | 静止 |
| `upper_l` / `upper_r` | 肩甲 + 上臂 | 肩 (306,250) / (438,250) |
| `fore_l` / `fore_r` | 前臂 + 腕带 + 手套 | 肘 (281,385) / (463,385) |
| `head` | 脸 + 刘海 + 护目镜 | 颈 (372,214) |

前臂**先绕肘转，再继承上臂的肩旋转**（Canvas 嵌套 transform）。
待机时两臂肘角反向微曲 (`elbow` 通道) + 呼吸时收放，直筒手臂产生关节感。

### 8.2 关键的坑
- **base 只挖前臂，别挖上臂**：挖上臂后要用 Qwen-Image-Edit 的「去手臂」图补，
  该图把臂根填成白色战衣，抬臂时露出白洞。保留原图深色上臂像素当袖底即可。
- **原图手臂是笔直画的**，拆两段转大角度会像「手臂被折断」，做不出真招手。
  大动作仍由 `wave.webp` / `fist.webp` 等真实视频承担，皮套只管连续微动。
- 上下臂在 y=370~400 有 30px 重叠 + alpha 渐隐，转开不露硬边。
- 素材放独立目录 `assets/assistant/puppet_v2/`，不覆盖 v1，保证回退链完整。

### 8.3 降级链
`v2 六层 → v1 四层 → WebGL 形变 → 静态图`。
接入点在 `assistant.js` 的 `build()`：`fallbackV1()` / `fallbackRig()`；
v2 有 `layerCount===6` 自检，缺层自动降级。

### 8.4 验收（云上 53988，CDP headless）
- `layerCount=6`，`channels` 含新增 `elbow`，canvas 352x480
- 待机 3.5 秒画布 alpha 签名 202716 → 204166（确实在动）
- `act('wave')` / `pulse('nod')` 无异常，控制台 **0 报错**
- 截图：立绘完整，肩肘无白洞/断层
- commit `7303d71` 已推 Gitee dev

生成脚本：`cut_layers_v2.py`（切层+姿态图）、`assistant_puppet_v2.js`（播放器）、
`test_puppet_v2_cdp.js`（验收）。

## 9. AI 真抬臂招手 pose（2026-11-26）

### 9.1 为什么不用皮套关节做招手
皮套 v2 的直臂素材是「笔直画的」，拆两段旋转大角度会像手臂被折断，
做不出自然的招手。改由 ComfyUI 直接生成一张真抬臂姿势。

### 9.2 素材
- `wave_pose.webp`（68KB）：Qwen-Image-Edit 2511 生成，prompt 指定画面左臂举到头侧、
  手掌张开，白底泛洪抠透明后缩放对齐到 768×1024
- `wave_hand.webp`（5KB）：从 pose 裁出掌部 box=[175,28,300,138]

### 9.3 播放器 `assistant_wave.js`
- canvas **全权绘制** pose（CSS `.has-wave #naImg{hidden!important}` 让 img 让位），
  先 `clearRect` 擦掉底图掌部，再画摆动掌 —— 否则底图掌 + canvas 掌会双掌重影
- 掌部绕腕关节 (215,128) 摆：2.6Hz / 12°，起止收势
- **统一 canvas 绝对坐标**做 rotate（混用相对偏移会把掌画到脸旁、和手臂脱节）
- 只有手掌在动，身体/头/腿全静态，符合「不整图动」

### 9.4 接入
- `VID_ACT.wave` → `puppet_v2/wave_pose.webp`
- `setBody()`：wave 时加 `has-wave` 类启动摆动，非 wave 清除
- `novaAssistant.actByName(name, dur)` 精确触发钩子
- 待机 12% 概率主动招手

### 9.5 验收
CDP 实测：`imgSrc=wave_pose` / `waveActive=true` / 掌部 39884px 在动 /
双掌重影与白洞已消除 / 皮套 v2 `layerCount=6` 回归通过 / 控制台 0 报错。
commit `1de21ef`。

---

## 10. 网红手势舞（2026-11-26 上线）

### 10.1 选曲依据（当下真实热点，非拍脑袋）

2026 年 11 月抖音/TikTok 正刷屏的是**手势舞**（上半身手/臂动作为主，
门槛低、可复制、卡点强），正好契合「不整图假动、只动关节」的原则：

| 舞蹈 | 热度来源 | 动作特征 |
|---|---|---|
| 茉茉手势舞 | 「我家门口新开了一朵茉莉」，11/18 起艺人接力、多话题上热搜 | 双手开花、凑鼻闻香 |
| 烂奇迹手势舞 | 《不小心惹了上帝》BGM，11 月上旬起爆 | 摊手、胸前划手、波浪、托腮 |

TikTok 侧同期有 Jingle Bell Brazil / Tsundere Hmph 等，但多为双人/道具舞，
单人立绘还原度低，暂不做。

### 10.2 生成管线（复用已验证的白底 I2V）

素材生成脚本在 `designs/assistant-src/gen_dance.py`，抠图在 `build_dance.py`
（两台机器的本地工作区，非仓库内）。

```
白底母版 assistant_full_master.png (768x1024)
  → MiniMaxH3 ImageToVideo（96 帧 / seed 6311 茉茉、6329 烂奇迹）
  → dn_<seed>_*.webp（白底动态）
  → 局部方差法抠图（build_dance.py，对齐 486px / 12fps / 取 40 帧）
  → webp_final/{molu,lanqiji}.webp（624KB / 670KB，透明率 ~70%）
```

**踩坑**：烂奇迹第一版（seed 6317）提示词写了「情绪手势舞/表情认真」，
H3 把情绪脑补成**暗色舞台聚光灯**背景，方差法按白底抠 → 中间帧透明率 0、
深色背景抠不掉。修法：去掉所有情绪词，只写纯手部动作 + 强化
「全身入画、纯白背景、不出现任何背景物体」，换 seed 6329 重生成即正常。
**规律：I2V 提示词里任何带氛围/情绪的形容词都可能被脑补成场景。**

### 10.3 接入方式（零新播放器）

两支舞作为 `VID_ACT` 条目接入，直接复用现有的 `playAct` / `setBody` /
素材预加载 / 气泡台词全套机制——**没有新写播放器**，降级链和待机调度完全不变：

```js
molu:    { src:'/assets/assistant/molu.webp',    lines:[...], dance:true },
lanqiji: { src:'/assets/assistant/lanqiji.webp', lines:[...], dance:true },
```

三个唤起入口：
- **右键菜单** → 「💃 跳网红舞」→ `pickDance()` 随机挑一支
- **主对话** @助手说「跳个舞 / 跳茉茉 / 跳烂奇迹 / 来一段」→ `ask()` 本地关键词拦截直接跳
  （不等 LLM——LLM 不知道新舞蹈键名；拦截在 `busy=true` 后先 `busy=false`，
  否则 `playAct` 内的 `canIdle()` 会把动作拦掉）
- **控制台** `novaAssistant.dance('molu'|'lanqiji')` 精确点名（验收钩子）

**踩坑**：`pickDance` 第一版定义在 `openPlayMenu()` 内部，但主菜单点击处理器在
`buildMenu()` 里，两者是兄弟函数 → 主菜单点击时 `ReferenceError`。
修法：把 `pickDance` 提到全局作用域。

### 10.4 验收（CDP /snap/bin/chromium headless）

- `novaAssistant.dance` / `actByName` 接口存在，18 种特效层在线
- 素材 HTTP 200，触发后 `class=act-molu has-vid`、`imgSrc=molu.webp`
- **截图对比**：助手头像区（176x240）间隔 600ms 截 4 次，MD5 全不同 → 动画真在播
- **注意**：用 `drawImage(img)` 采样像素验证动画会得到「假的静止」——
  headless chromium 对动画 WebP 的 `drawImage` 只取首帧。必须用
  `Page.captureScreenshot` 对比真实渲染结果，别被误报带偏。
- 控制台 0 报错

**结论**：这是首批「跟着真实热点走的动作」，也是第一次把外部时效热点
接进助手动作体系。后续热点舞蹈可照 10.2 管线批量产出，纯增量、不动架构。

---

## 11. 国风/非遗舞蹈：团扇舞 + 魔性四连（2026-11-27 上线）

### 11.1 需求与选曲

用户反馈「都是手势舞吗，没有琵琶语那种吗」——前一批两支都是手部为主，
缺有身段、有道具、全身律动的中国古典舞。补两类：

| 舞蹈 | 来源 | 特点 |
|---|---|---|
| 团扇舞（pipa） | 《琵琶语》意象，团扇身段 | 手臂举扇+侧身 |
| 闪身步（shanshen） | 安徽花鼓灯（国家级非遗），单平台80亿播放四连之一 | 腰胯拧转、重心侧闪 |
| 浪子踢球（langzi） | 花鼓灯「兰花」娇嗔身段 | 抬腿前伸、双臂展开 |
| 狗熊哆嗦毛（gouxiong） | 山东鼓子秧歌，打工人解压梗 | 微蹲+全身震颤 |
| 摇头晃脑（yaotou） | 鼓子秧歌四连之一 | 头颈晃动+上身摇摆 |

### 11.2 I2V 场景脑补：这一批踩的核心坑

**规律：提示词里带「文化意象词」会被 H3 脑补成场景，负面词压不住。**
三次团扇舞 + 一次浪子踢球都中招：

| 版本 | 意象词 | 脑补结果 | 修法 |
|---|---|---|---|
| pipa 7001 | 「团扇」 | 团扇变刀剑 + 换高跟鞋 | 强化"圆形扇子不变武器" |
| pipa 7021 | 「团扇/白色扇面」 | 脑补**客厅**（沙发/窗/吊灯/植物） | — |
| langzi 7007 | 「踢球/勾踢」 | 脑补**客厅**（踢球的场景联想） | 去掉"球"字，改"抬腿前伸" |
| pipa 7037 ✅ | 「圆形白色扁盘子」(去掉团扇/琵琶/江南) | 纯白背景、圆盘稳定 | 成功 |

**可执行规则**：I2V 提示词只写**物理动作 + 物体形状颜色**，绝不写文化意象词
（团扇/琵琶/江南/舞台/踢球/情绪）。这类词会触发模型脑补完整场景。
对比：纯身体动作的闪身步/狗熊/摇头晃脑一次过，有道具/意象的全踩坑。
抠图侧证据：场景脑补帧透明率掉到 0~2%（白底方差法抠不掉客厅），
正常帧稳定在 60~80%——**透明率是场景脑补的早期报警器**。

### 11.3 接入（沿用 VID_ACT，零新播放器）

- Menu 二级：`💃 跳网红舞`（原两支手势舞）/ `🏮 国风/非遗舞`（本批5支随机）
- `ask()` 关键词：团扇/琵琶/非遗/闪身步/浪子踢球/狗熊/哆嗦毛/摇头晃脑/国风/古典舞
- `novaAssistant.dance(name)` 支持全部 7 支；`pickFolkDance()` 全局函数随机挑
- 特效：国风支用 `petal`（花瓣）替代 `note`（音符）

### 11.4 验收

- 5 支素材 HTTP 200（647~715KB），JS 12 处接入标记，服务 active
- CDP 逐支触发：`src` 正确、`act-<name>` class 正确、
  间隔 600ms 两次截图 MD5 全不同（真在播）、控制台 0 报错
- **取舍说明**：最终团扇是素白圆盘（无水墨图案）——带"水墨/江南"必脑补场景，
  先保证「稳」交付；要图案需另赌一次 seed。
