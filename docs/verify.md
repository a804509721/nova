# 改动怎么自测（验收手册）

每个改动都给了「怎么做 → 期望看到什么」。命令里的 `$B` 和 `$TOK` 先这样取：

```bash
B=$NOVA_SHELL_URL
PID=$(ss -lntp | grep ":${B##*:}" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
TOK=$(tr '\0' '\n' < /proc/$PID/environ | grep '^NOVA_TOKEN=' | cut -d= -f2-)
```

`TOK` 是主令牌，只在**电脑本机**用；手机用配对拿到的设备令牌。

---

## 一、跑测试（最快，不用点界面）

```bash
cd /home/ubuntu/nova

# 外壳全量（约 1 分钟；带 NOVA_SHELL_URL 会多做 8 个在线用例）
NOVA_SHELL_URL=$B node --test tests/ | tail -5

# 只跑某几项
node --test tests/artifacts.test.js tests/media.test.js tests/meetings.test.js \
              tests/pairing.test.js tests/plugin-sdk.test.js tests/trace-store.test.js

# 内核
kernel/.venv/bin/python -m unittest -q kernel.tests.test_read_parallel kernel.tests.test_tool_summary

# 测试密度体检
node scripts/test-density.js
```

**当前基线**：外壳 304 例 → 295 过、1 例既有 `path-guard` 失败、8 例需在线令牌而 skip。
只有这 1 例红，其它红就是回归。

---

## 二、界面点两下（改的是前端）

```bash
node scripts/ui-measure.js --url $B --width 1600 --height 1000 --assert nav \
     --probeViews Library,Memory,Skills,Mcp,Usage,Events,Runtime,Channels,Chat,Settings,Files,Tasks,Apps,Canvas
# 期望 "ok": true、"overflowX": 0、"count": 17、每个 probe 都 active/shown 且 textLen>0

node scripts/ui-measure.js --url $B --width 1600 --height 1000 --lang en-US --assertLang main
# 期望 langCheck.cjkCount = 0（侧栏+会话骨架没中文了）

node scripts/ui-measure.js --url $B --width 1600 --height 1000 --lang en-US --assertLang roundtrip
# 期望 roundtrip.lang = "zh-CN"、cjkInNav = 15
```

手机布局（要一台设备令牌，见下方「配对」）：

```bash
node scripts/ui-measure.js --url $B --width 390 --height 844 --token <设备令牌> --assert mobile
# 期望 overflowX=0、panelShown=true、navVisible=17、touchTargets=0
```

界面上手点：
- **画布**：侧栏「内容 → 画布」→ 新建看板 → 加卡 → 拖到另一列 → 刷新页面，卡片还在。
- **语言**：侧栏「系统 → 语言」→ 英文界面；再点一次回中文。
- **配对**：侧栏「系统 → 配对手机」→ 出现 6 位码 + 地址。

---

## 三、接口层面（改的是后端）

```bash
# 画布：建 → 列表 → 读
A=$(curl -s -X POST -H "x-nova-token: $TOK" -H 'Content-Type: application/json' \
  -d '{"convId":"test","kind":"board","title":"验收","body":{"columns":[{"title":"待办","cards":["a"]}]}}' $B/api/artifacts)
ID=$(echo $A | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
curl -s -H "x-nova-token: $TOK" "$B/api/artifacts?convId=test"            # 期望 200 + 1 条
curl -s -H "x-nova-token: $TOK" "$B/api/artifacts/get?convId=test&id=$ID" # 期望 body 原样

# 媒体：上限与类型
head -c 1024 /dev/urandom > /tmp/x.mp4
curl -s -X POST -H "x-nova-token: $TOK" -H 'Content-Type: application/json' \
  -d "{\"name\":\"x.mp4\",\"data\":\"$(base64 -w0 /tmp/x.mp4)\"}" $B/api/upload
# 期望 {"kind":"video",...,"url":"/uploads/..."}；再发个 41MB 的会得 413
curl -s -H "x-nova-token: $TOK" "$B/api/media?limit=5"

# 会议 + 语音识别未配置的诚实返回
curl -s -H "x-nova-token: $TOK" $B/api/meetings
curl -s -X POST -H "x-nova-token: $TOK" $B/api/meetings/transcribe   # 期望 501 + need 两个环境变量

# 插件（坏插件不拖垮启动）
curl -s -H "x-nova-token: $TOK" $B/api/plugins/status | python3 -m json.tool
curl -s -H "x-nova-token: $TOK" $B/api/example-ping/ping

# 决策轨迹
curl -s -H "x-nova-token: $TOK" "$B/api/traces?convId=50b86d564adf" | head -c 300
```

---

## 四、Webhook 签名

```bash
HK=$(curl -s -H "x-nova-token: $TOK" $B/api/hooks | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
BODY='{"prompt":""}'; TS=$(date +%s%3N)
SIG="sha256=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac "$HK" -r | cut -d' ' -f1)"

curl -s -o /dev/null -w "正确签名 %{http_code}\n" -X POST $B/api/hooks/$HK \
  -H "Content-Type: application/json" -H "X-Nova-Timestamp: $TS" -H "X-Nova-Signature: $SIG" -d "$BODY"
# 期望 400（签名过了，只是 prompt 空）
curl -s -o /dev/null -w "篡改 body %{http_code}\n" -X POST $B/api/hooks/$HK \
  -H "Content-Type: application/json" -H "X-Nova-Timestamp: $TS" -H "X-Nova-Signature: $SIG" -d '{"prompt":" "}'
# 期望 401
```

---

## 五、手机配对（要一部手机）

1. 电脑：侧栏「系统 → 配对手机」，记下 6 位码。
2. 手机连同一局域网，打开 `http://<电脑IP>:53988/m.html`，输码。
3. 期望：显示「配对成功」→ 点进入 → 会话列表能出来（以前这里全是 401）。
4. 电脑上 `curl -s -H "x-nova-token: $TOK" $B/api/pair/devices` 能看到这台设备。
5. 想踢掉：`curl -s -X POST -H "x-nova-token: $TOK" -H 'Content-Type: application/json' -d '{"id":"<设备id>"}' $B/api/pair/revoke` → 手机上立刻 401。

---

## 六、改动生效的判断

| 改的是什么 | 怎么生效 |
|---|---|
| `apps/shell/src/*.js`（路由、存储） | **要重启**：`curl -s -X POST -H "x-nova-token: $TOK" $B/api/shell/restart` |
| `apps/shell/web/**`（页面/JS/CSS） | 刷新即可（版本号变了会强制拿新文件） |
| `kernel/**`（Python 内核） | 要重启（跟外壳一起重启即可） |
| `data/plugins/<name>/` | 不重启：`curl -s -X POST -H "x-nova-token: $TOK" $B/api/plugins/reload` |

怎么确认自己看到的是新版本：`ps -o lstart= -p $PID` 的启动时间要晚于你的改动时间。
