# Nova BUGLOG 台账

> 只记「静默失败」型缺陷：不报错、不崩，但行为和承诺不一致的。
> 每条必须有**可复现证据**，没有证据的怀疑不进本表。

---

## B-001 · git 工具可操作工作区外的仓库（工作区边界形同不存在）

- **发现**：2026-11-23，跑 `kernel/tests/test_*.py` 全套，`test_tool_workspace_guard` 失败
- **现象**：传 `C:\nonexistent-outside` 给 `git` 工具，返回 `Git error: /tmp/xxx/C:\nonexistent-outside`。
  路径没被拒绝，而是被**拼成工作区内的怪文件名**，然后交给 git 去报错。
- **根因**：`path_guard.resolve_within_workspace()` 用 `os.path.isabs()` 判断绝对路径。
  在 POSIX 上 `os.path.isabs("C:\\x")` 返回 `False`，于是越界意图被静默重写成工作区内相对路径。
- **修法**：识别盘符（`X:`）与 UNC（`\\\\host`）前缀，POSIX 上直接判越界；
  `NOVA_ALLOW_OUTSIDE_WORKSPACE=1` 仍可显式豁免。
- **影响面**：`git` / 文件读写等所有走 path_guard 的工具。属安全边界漏口子，非功能性小问题。
- **回归**：`test_tool_workspace_guard.py` 5/5 通过。

## B-002 · 回滚 `remove_created` 恒判定 0 个新建文件

- **发现**：同日全套测试，`test_checkpoint.py::test_remove_created_is_opt_in` 间歇失败（单独跑通过，连跑失败）
- **现象**：快照后新建文件，`restore(dry_run, remove_created=True)` 报 `to_delete = 0`，
  真正执行则新建文件**全部残留**——回滚干不干净，用户看不出来。
- **根因**：判据是 `mtime > created`。实测 `created = 1795431702.829`、
  `mtime = 1795431702.8287296`，早 **0.18 毫秒**，同一毫秒内新建的文件被判成旧文件。
  单独跑机器较慢跨了毫秒边界就"通过"，这正是间歇性的来源。
- **修法**：引入 `NEW_FILE_TOLERANCE = 1.0` 秒容差；误删风险由"文件不在快照清单内"这道前提兜住。
- **影响面**：`checkpoint`/`rollback` 工具的 `remove_created=true`。
- **回归**：`test_checkpoint.py` 14/14 通过；全量 36/36。

---

## 教训

两条都是**同一个模式**：判据在"正常路径"下成立，在边界条件下静默失效，
而失败方向都指向"看起来做了，其实没做"。凡是"是否越界""是否新建"这类判断，
必须有容差/显式前缀识别，不能依赖 `os.path.isabs`、浮点时间戳这种恰好能用的东西。
