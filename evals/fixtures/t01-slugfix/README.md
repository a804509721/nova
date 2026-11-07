# slug

标题转 URL slug 的小工具。

## 规则

1. 一律转小写
2. 只保留 `a-z` 和 `0-9`，其它字符都当分隔符
3. 连续分隔符统一压缩成一个 `-`
4. 结果首尾不能有 `-`
5. `null` / `undefined` 返回空字符串

## 运行测试

```
node test/slug.test.js
```
