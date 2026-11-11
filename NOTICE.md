# 第三方声明（NOTICE）

本仓库整体以 MIT 许可发布，见根目录 [`LICENSE`](LICENSE)。

## kernel/ 的衍生代码

`kernel/` 下的部分代码衍生自 **NousResearch/hermes-agent**（MIT）。
按 MIT 的要求，其原始版权声明必须随代码保留，因此位于
[`kernel/LICENSE`](kernel/LICENSE)：

```
MIT License

Copyright (c) 2024 Nous Research
```

**两个 LICENSE 的关系**：

- 根目录 `LICENSE` 覆盖整个仓库（含 `apps/`、`scripts/`、`tests/` 等自有代码）；
- `kernel/LICENSE` 只承载上游版权声明，不用来替换根许可；
- 若后续从其他项目引入代码，请在该文件追加对应声明，而不是覆盖它。

## 依赖

运行时依赖（`ws`、`httpx`、`pydantic`、`openai`、`mcp`、`paramiko` 等）各自遵循其
许可证，未在此逐一列举；发行二进制/镜像时请自行核对依赖清单。
