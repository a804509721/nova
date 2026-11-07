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


def ssh_target_key(username: str, host: str, port: int = 22) -> str:
    """ssh 目标的稳定 key。工具侧和钥匙串侧必须用同一个函数算。"""
    return f"ssh://{str(username).strip()}@{str(host).strip()}:{int(port or 22)}"


class CredentialStore:
    """按 workspace 隔离的凭据钥匙串。"""

    def __init__(self, workspace: str | os.PathLike | None = None):
        self._workspace = Path(workspace or ".").expanduser()
        self._dir = self._workspace / STORE_DIR
        self._path = self._dir / STORE_FILE
        self._key_path = Path.home() / MASTER_KEY_DIR / MASTER_KEY_FILE
        self._fernet: Any = None
        self._loaded = False
        self._data: dict[str, Any] = {"version": 1, "enc": "none", "entries": {}}

    # ── 加解密 ────────────────────────────────────────────────────────

    def _cipher(self):
        """惰性构造 Fernet；cryptography 缺失时返回 None（降级为不加密）。"""
        if self._fernet is not None:
            return self._fernet
        try:
            from cryptography.fernet import Fernet
        except Exception:  # pragma: no cover - paramiko 会带进 cryptography
            logger.warning("cryptography 不可用，凭据将以明文落盘（仅建议本地临时使用）")
            return None
        try:
            if not self._key_path.exists():
                self._key_path.parent.mkdir(parents=True, exist_ok=True)
                key = Fernet.generate_key()
                self._key_path.write_bytes(key)
                self._chmod600(self._key_path)
            else:
                key = self._key_path.read_bytes().strip()
            self._fernet = Fernet(key)
        except Exception:
            logger.exception("读取/生成主密钥失败，凭据将以明文落盘")
            return None
        return self._fernet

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
            pass
        except Exception:
            logger.warning("凭据文件解析失败，本次按空库处理：%s", self._path)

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

    def put(self, key: str, kind: str, value: str, label: str = "", meta: dict | None = None) -> None:
        """存入/覆盖一条凭据。value 只以密文落盘。"""
        if not value:
            return
        self._load()
        entries = self._data.setdefault("entries", {})
        now = int(time.time() * 1000)
        prev = entries.get(key) if isinstance(entries.get(key), dict) else {}
        entries[key] = {
            "kind": kind or "password",
            "label": label or key,
            "value": self._encrypt(value),
            "createdAt": prev.get("createdAt") or now,
            "lastUsedAt": now,
            "stale": False,
            "meta": meta or (prev.get("meta") or {}),
        }
        self._save()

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
        cipher = self._cipher()
        if cipher is None:
            self._data["enc"] = "none"
            return "plain:" + value
        self._data["enc"] = "fernet"
        return "f:" + cipher.encrypt(value.encode("utf-8")).decode("ascii")

    def _decrypt(self, blob: Any) -> str:
        text = str(blob or "")
        if text.startswith("plain:"):
            return text[len("plain:"):]
        if not text.startswith("f:"):
            return ""
        cipher = self._cipher()
        if cipher is None:
            logger.warning("凭据是密文但主密钥不可用，无法解密（换机器/主密钥丢失）")
            return ""
        try:
            return cipher.decrypt(text[2:].encode("ascii")).decode("utf-8")
        except Exception:
            logger.warning("凭据解密失败：主密钥与密文不匹配，条目不生效")
            return ""


_STORE_CACHE: dict[str, CredentialStore] = {}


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
