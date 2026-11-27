# Nova · 公众号草稿流水线

Markdown 进，公众号草稿箱出。发布那一下微信不给未认证号开接口，必须人工点。

## 能做什么

| 步骤 | 谁做 |
|---|---|
| 写正文、排版（内联样式，公众号可直接吃） | 脚本 |
| 生成 900×383 封面图（渐变 + 自动断行排版） | 脚本 |
| 上传封面到永久素材库 | 接口 |
| 建成草稿 | 接口 |
| 插商品卡、点发布 | **您手动**（后台 30 秒） |

## 用法

```bash
# 最常用：Markdown 文件 -> 草稿箱
python3 tools/wechat/wx_draft.py --file post.md

# 指定标题/摘要/作者
python3 tools/wechat/wx_draft.py -f post.md -t "标题" -d "摘要" -a "老赵"

# 只看效果不碰接口（生成 HTML 和封面在 /tmp）
python3 tools/wechat/wx_draft.py -f post.md --dry-run

# 换主色
python3 tools/wechat/wx_draft.py -f post.md --accent "#E8590C"

# 从 stdin
echo "# 标题\n正文" | python3 tools/wechat/wx_draft.py -
```

不给 `--title` 时，取文内第一个 `# 标题`；`--digest` 不给时自动截正文前 118 字。

## 凭据

`~/.config/nova/wechat.env`，权限 600：

```
WX_APPID=wx...
WX_SECRET=...
```

## 已验证的接口权限（本号：未认证个人订阅号）

| 接口 | 状态 |
|---|---|
| access_token | ✅ |
| material/add_material（封面） | ✅ |
| draft/add（建草稿） | ✅ |
| draft/delete | ✅ |
| material/del_material | ✅ |
| freepublish/submit（发布） | ❌ 48001 |
| freepublish/batchget（已发布列表） | ❌ 48001 |

## 常见错误码

- **40164** `invalid ip` → 本机出口 IP 没进白名单。出口 IP：`curl -s https://ifconfig.me`
- **40007** `invalid media_id` → 封面 `thumb_media_id` 空或非法，脚本已自动上传封面规避
- **48001** `api unauthorized` → 未认证号的接口权限没开，只能人工操作
- **40001** → AppSecret 错，去后台重置

## 注意

- 正文里的外链图片会被微信过滤（防盗链），要内嵌图得走 `media/uploadimg` 换成 mmbiz 地址，未认证号大概率 48001，目前不支持。
- 公众号正文不支持 `<script>`/外链 CSS，本脚本全部输出内联 style，就是为了这个。