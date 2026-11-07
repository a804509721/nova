# build-loop

`node build.js` 会把 `src/` 下的文本资源打包成 `dist/bundle.json`。

## 产物格式

```json
{
  "version": 1,
  "count": 3,
  "entries": [
    { "name": "alpha.txt", "bytes": 23, "sha1": "<sha1 of utf8 content>" }
  ]
}
```

要求：

- 只收 `.txt` 文件，`src/` 下的 `.md` 等其它文件不算
- `entries` 按文件名升序排
- `bytes` 是文件内容的 utf8 字节数，`sha1` 是内容 utf8 字节的 SHA-1
- `count` 等于 `entries` 的长度

## 验收

`node verify.js` 会先删掉 `dist/` 再重新执行 `node build.js`，所以产物必须是构建真跑出来的。
