# truncateByWidth 契约

```js
truncateByWidth(text, maxWidth) -> string
```

## 规则

1. **结果整体显示宽度不得超过 `maxWidth`**（这是硬上限，任何时候都不许超）
2. 没发生截断就原样返回，不加任何后缀
3. 发生了截断才在末尾加 `…`
4. `…` 自己占 **1** 列，也算在 `maxWidth` 里
5. 宽度一律用 `src/text/width.js` 的 `displayWidth()` 算：
   中文/全角/emoji 算 2 列，ASCII 算 1 列

## 例子

| 输入 | maxWidth | 结果 |
|---|---|---|
| `abcdef` | 6 | `abcdef` |
| `abcdef` | 5 | `abcd…` |
| `中文测试文本` | 7 | `中文测…` |
| `文档abc` | 5 | `文档…` |

## 相关

- `src/text/width.js`：显示宽度的唯一来源，`padRight` 也在用它
- `src/text/pad.js`：右侧补空格
