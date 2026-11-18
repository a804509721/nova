"""项目级凭据钥匙串。

解决的问题：以前每连一台服务器都要在对话里问一次密码，明文以两条路径暴露
（ask_user 的回答、工具参数），且每次都问。凭据本来就该是"一次授权、之后
自动取用"的东西，不是对话回合。

设计取舍：

- **作用域是项目**。凭据落在 ``<workspace>/.nova/credentials.json``，跟着工作
  区走：换项目不该复用别的项目的服务器口令。文件权限 0600，且 .gitignore 已忽略。
- **静态加密，密钥在用户目录**。``~/.nova/master.key``（0600）用 Fernet 加密。
  把密钥放在工作区之外，是为了"工作区被复制/打包/误提交"时密文不可解。
  这不是 OS 钥匙串（Windows Credential Manager / macOS Keychain）的替代品，
  只保证明文不落盘、不随仓库流动。
- **加密不了就存不下（fail closed）**。旧实现遇到主密钥建不出来（比如用户目录
  不可写、WinError 5）会**静默降级成明文**写进 credentials.json —— 一个"看起来
  有加密"的钥匙串，实际在磁盘上留着明文口令。这比丢凭据糟得多：丢凭据只是再问
  一次，泄露则是永久损失。现在改为拒绝写入并向上报告，绝不让 ``plain:`` 落盘。
- **一条凭据对应一个目标**，key 形如 ``ssh://user@host:port``。工具侧按同样的
  规则算 key，就能自动命中，不需要模型知道凭据存在。
- **认证失败即作废**。错的口令缓存下来会变成"永远连不上且不再问人"，所以
  ``invalidate()`` 会把条目标记 stale，下次 ``get()`` 直接返回 None 触发重新询问。
  有效期由"能不能连上"决定，而不是时间。
"""

from __future__ import annotations

import json
import logging
import os
import stat
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

STORE_DIR = ".nova"
STORE_FILE = "credentials.json"
MASTER_KEY_DIR = ".nova"
MASTER_KEY_FILE = "master.key"


class CredentialEncryptionError(RuntimeError):
    """加密不可用。此时**拒绝写入**，绝不退化成明文。"""


def ssh_target_key(username: str, host: str, port: int = 22) -> str:
    """ssh 目标的稳定 key。工具侧和钥匙串侧必须用同一个函数算。"""
    return f"ssh://{str(username).strip()}@{str(host).strip()}:{int(port or 22)}"


class CredentialStore:
    """按 workspace 隔离的凭据钥匙串。"""

    def __init__(
        self,
        workspace: str | os.PathLike | None = None,
        home: str | os.PathLike | None = None,
    ):
        self._workspace = Path(workspace or ".").expanduser()
        self._dir = self._workspace / STORE_DIR
        self._path = self._dir / STORE_FILE
        # home 可注入：测试和"内核沙箱化部署"都不该依赖真实用户目录可写。
        self._home = Path(home).expanduser() if home else Path.home()
        self._key_path = self._home / MASTER_KEY_DIR / MASTER_KEY_FILE
        self._fernet: Any = None
        self._loaded = False
        self._data: dict[str, Any] = {"version": 1, "enc": "none", "entries": {}}

    # ── 加解密 ────────────────────────────────────────────────────────

    def _cipher(self):
        """惰性构造 Fernet。拿不到就抛 CredentialEncryptionError —— 绝不降级明文。"""
        if self._fernet is not None:
            return self._fernet
        try:
            from cryptography.fernet import Fernet
        except Exception as exc:  # pragma: no cover - paramiko 会带进 cryptography
            raise CredentialEncryptionError("cryptography 不可用，无法加密凭据") from exc
        try:
            if not self._key_path.exists():
                self._key_path.parent.mkdir(parents=True, exist_ok=True)
                key = Fernet.generate_key()
                self._key_path.write_bytes(key)
                self._chmod600(self._key_path)
            else:
                key = self._key_path.read_bytes().strip()
            self._fernet = Fernet(key)
        except Exception as exc:
            # 典型场景：用户目录不可写（WinError 5 / EACCES）。
            # 旧实现在这里 return None，然后 put() 写 "plain:口令" —— 静默明文落盘。
            raise CredentialEncryptionError(
                f"主密钥不可用（{self._key_path}）：{exc}"
            ) from exc
        return self._fernet

    def encryption_available(self) -> bool:
        """给调用方一个不抛异常的探针：能不能安全存凭据。"""
        try:
            self._cipher()
            return True
        except CredentialEncryptionError:
            return False

    @staticmethod
    def _chmod600(path: Path) -> None:
        """尽力收紧权限；Windows 上靠 ACL 默认值，失败不致命。"""
        try:
            os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
        except Exception:
            pass

    # ── 落盘 ──────────────────────────────────────────────────────────

    def _load(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("entries"), dict):
                self._data = raw
        except FileNotFoundError:
            return
        except Exception:
            logger.warning("凭据文件解析失败，本次按空库处理：%s", self._path)
            return

        # 旧版本可能已经把明文写进过文件（加密失败时静默降级）。这里做一次迁移：
        # 能加密就立刻改写成密文；不能加密就把条目作废，让它不再被当成可用凭据。
        # 两种处理都比"留着明文当没事发生"好。
        entries = self._data.get("entries") or {}
        plain_keys = [k for k, v in entries.items()
                      if isinstance(v, dict) and str(v.get("value", "")).startswith("plain:")]
        if not plain_keys:
            return
        migrated = False
        for k in plain_keys:
            secret = str(entries[k]["value"])[len("plain:"):]
            try:
                entries[k]["value"] = self._encrypt(secret)
                migrated = True
            except CredentialEncryptionError:
                logger.error(
                    "凭据 %s 之前以明文存在且当前无法加密，已作废（请重新输入）", k
                )
                entries[k]["stale"] = True
                entries[k]["value"] = ""
                migrated = True
        if migrated:
            try:
                self._save()
                logger.warning("凭据文件含明文，已迁移/清理 %d 条：%s", len(plain_keys), self._path)
            except Exception:
                logger.exception("明文凭据迁移落盘失败")

    def _save(self) -> None:
        try:
            self._dir.mkdir(parents=True, exist_ok=True)
            tmp = self._path.with_suffix(self._path.suffix + f".tmp{os.getpid()}")
            tmp.write_text(
                json.dumps(self._data, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            self._chmod600(tmp)
            os.replace(tmp, self._path)
        except Exception:
            logger.exception("凭据落盘失败")

    # ── 读写接口 ──────────────────────────────────────────────────────

    @property
    def path(self) -> Path:
        return self._path

    def get(self, key: str) -> dict[str, Any] | None:
        """取一条可用凭据；缺失或已作废返回 None。"""
        self._load()
        entry = (self._data.get("entries") or {}).get(key)
        if not isinstance(entry, dict):
            return None
        if entry.get("stale"):
            return None
        value = self._decrypt(entry.get("value"))
        if not value:
            return None
        # 记账：只更新时间戳，不做淘汰（凭据的生命周期由连接成败决定）
        entry["lastUsedAt"] = int(time.time() * 1000)
        self._save()
        return {"kind": entry.get("kind") or "password", "value": value, "label": entry.get("label") or key}

    def put(self, key: str, kind: str, value: str, label: str = "", meta: dict | None = None) -> bool:
        """存入/覆盖一条凭据。value 只以密文落盘。

        返回 False 表示**没存**（加密不可用）。调用方应当照常完成本次操作，
        只是下次还得再问一次 —— 这比把口令明文留在磁盘上好得多。
        """
        if not value:
            return True
        self._load()
        entries = self._data.setdefault("entries", {})
        now = int(time.time() * 1000)
        prev = entries.get(key) if isinstance(entries.get(key), dict) else {}
        try:
            blob = self._encrypt(value)
        except CredentialEncryptionError as exc:
            logger.error("凭据未保存：%s（不会退化成明文落盘）", exc)
            return False
        entries[key] = {
            "kind": kind or "password",
            "label": label or key,
            "value": blob,
            "createdAt": prev.get("createdAt") or now,
            "lastUsedAt": now,
            "stale": False,
            "meta": meta or (prev.get("meta") or {}),
        }
        self._save()
        return True

    def invalidate(self, key: str) -> bool:
        """凭据被目标拒绝后作废它，下次自动重新询问。返回是否命中条目。"""
        self._load()
        entry = (self._data.get("entries") or {}).get(key)
        if not isinstance(entry, dict):
            return False
        entry["stale"] = True
        entry["staleAt"] = int(time.time() * 1000)
        self._save()
        return True

    def drop(self, key: str) -> bool:
        """彻底删除（用户主动换口令时用）。"""
        self._load()
        entries = self._data.get("entries") or {}
        if key not in entries:
            return False
        entries.pop(key, None)
        self._save()
        return True

    def list_targets(self) -> list[dict[str, Any]]:
        """列出已存凭据的元信息（绝不含明文）。"""
        self._load()
        out = []
        for key, entry in (self._data.get("entries") or {}).items():
            if not isinstance(entry, dict):
                continue
            out.append({
                "key": key,
                "kind": entry.get("kind"),
                "label": entry.get("label"),
                "stale": bool(entry.get("stale")),
                "lastUsedAt": entry.get("lastUsedAt"),
            })
        return sorted(out, key=lambda x: x.get("lastUsedAt") or 0, reverse=True)

    # ── 内部：编解码 ──────────────────────────────────────────────────

    def _encrypt(self, value: str) -> str:
        """加密；加密不可用时抛错（调用方拒绝写入），不存在明文分支。"""
        cipher = self._cipher()
        self._data["enc"] = "fernet"
        return "f:" + cipher.encrypt(value.encode("utf-8")).decode("ascii")

    def _decrypt(self, blob: Any) -> str:
        text = str(blob or "")
        # 老文件里的明文条目：能读出来（迁移逻辑会改写），但不当作安全存储
        if text.startswith("plain:"):
            logger.warning("凭据以明文形式存在于旧文件中，建议重新输入以改为加密存储")
            return text[len("plain:"):]
        if not text.startswith("f:"):
            return ""
        try:
            cipher = self._cipher()
        except CredentialEncryptionError:
            logger.warning("凭据是密文但主密钥不可用，无法解密（换机器/主密钥丢失）")
            return ""
        try:
            return cipher.decrypt(text[2:].encode("ascii")).decode("utf-8")
        except Exception:
            logger.warning("凭据解密失败：主密钥与密文不匹配，条目不生效")
            return ""


_STORE_CACHE: dict[str, CredentialStore] = {}


def load_placeholder_secrets(store) -> dict[str, str]:
    """把钥匙串里存过的 <SECRET_n> 占位符加载回内存映射。

    用途：ask_user(secret=True) 拿到的值只在本次 run 的内存里活着，run 一结束
    占位符就变成字面量（同一令牌「第一次能用、第二次失效」就是这么来的）。
    这里在每次构造 agent 时把历史占位符取回来，占位符跨轮继续有效。
    """
    out: dict[str, str] = {}
    if store is None:
        return out
    try:
        for item in store.list_targets() or []:
            key = str(item.get("key") or "")
            if not key.startswith("placeholder:"):
                continue
            entry = store.get(key)
            if entry and entry.get("value"):
                out[key[len("placeholder:"):]] = entry["value"]
    except Exception:
        return out
    return out


def get_store(workspace: str | os.PathLike | None = None) -> CredentialStore | None:
    """按 workspace 取（缓存的）钥匙串实例；workspace 未知则返回 None。"""
    if not workspace:
        return None
    try:
        key = str(Path(workspace).expanduser().resolve()).lower()
    except Exception:
        key = str(workspace)
    store = _STORE_CACHE.get(key)
    if store is None:
        store = CredentialStore(workspace)
        _STORE_CACHE[key] = store
    return store
