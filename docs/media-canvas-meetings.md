# #5 媒体 / #6 会议 / #13 画布

三个都按"能跑 + 能验 + 说清哪里没做"的标准写。视频生成、实时语音**没做**，原因写在后面。

---

## #13 画布 / 看板（`src/artifacts.js` + `web/js/views/canvas.js`）

产物存 `<dataDir>/artifacts/<convId>/<id>.json`（0600），三种 `kind`：

| kind | 内容 | 渲染 |
|---|---|---|
| `board` | `{columns:[{title,cards:[]}]}` | 看板：加卡、删卡、**拖拽换列**，改完立即落盘 |
| `html` | 任意 HTML | `iframe sandbox="allow-scripts allow-forms"` + `referrerpolicy=no-referrer` |
| `markdown` | 纯文本 | `<pre>` 原样显示（不注入 HTML） |

接口：

```
GET  /api/artifacts?convId=c1            列表（只有元数据，不含 body）
GET  /api/artifacts/get?convId=c1&id=x   单块
POST /api/artifacts                      {convId,kind,title,body,id?}  id 相同 = 更新
POST /api/artifacts/delete               {convId,id}
```

约束（都有测试）：单块 ≤512KB、列 ≤12、卡 ≤100、`convId/id` 里的路径字符被剥掉
（`../../etc` 落不到目录外）、未知 kind 直接拒。

## #5 媒体（`src/media.js`）

上传走 `POST /api/upload`（base64），落 `<dataDir>/uploads/`，索引 `index.json`：

- **40MB 上限**（超了 413，且不落盘），空内容 400
- 类型判定 → `image / video / audio / file`，前端附件框现在 `accept` 里带 `audio/*`
- 文件名清洗：`/ \ : * ? " < > |` 空格和 `..` 片段全部替换，写不出上传目录
- `GET /api/media?limit=50` 列表、`POST /api/media/delete` 删除（文件一起删）

**理解半边**：图片走视觉模型（本来就有）。**视频/音频只是存下来给链接**，
真正理解要 STT / 视频模型凭据——没做，不假装。

## #6 会议（`src/meetings.js`）

会议记录 = 一段段带说话人的转录，落 `<dataDir>/meetings/<id>.json`（0600）。

```
GET  /api/meetings                       列表 + STT 是否配置
POST /api/meetings                       {title,convId}
POST /api/meetings/segment               {id,speaker,text}   手动/自动贴转录
GET  /api/meetings/transcript?id=x       [HH:MM:SS] 说话人: 内容 拼好的纪要备料
POST /api/meetings/audio                 {id,url}  挂录音（/uploads/...）
POST /api/meetings/transcribe            → 没凭据时 501，并说清要哪两个环境变量
```

**没做的**：实时语音识别、进会议机器人。`/api/meetings/transcribe` 在
`NOVA_STT_PROVIDER` + `NOVA_STT_KEY` 都配好之前返回 501 并列出所需变量；
配好之后当前也只返回"适配器未实现"——这条别当能用。

## 验收命令

```bash
node --test tests/artifacts.test.js tests/media.test.js tests/meetings.test.js
node scripts/test-density.js
```
