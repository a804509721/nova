# DevAgent Internationalization (i18n)
# Supports: zh-CN, en, ja
# All UI text is keyed and looked up from locale YAML files.

from __future__ import annotations

import os
import logging
from pathlib import Path
from typing import Any

import yaml

logger = logging.getLogger(__name__)

# Supported languages
SUPPORTED_LANGUAGES = ("en", "zh-CN", "ja")
DEFAULT_LANGUAGE = "en"

# Locate locale directory relative to this file
_PACKAGE_DIR = Path(__file__).resolve().parent.parent  # devagent/
_LOCALES_DIR_BUILTIN = _PACKAGE_DIR / "config" / "locales"
_LOCALES_DIR_USER = Path(os.path.expanduser("~/.devagent/locales"))


class I18N:
    """Singleton-ish internationalization manager.

    Usage:
        i18n = I18N.get_instance()
        i18n.set_language("zh-CN")
        text = i18n.t("tui.welcome")
    """

    _instance: I18N | None = None

    def __init__(self, language: str = DEFAULT_LANGUAGE):
        self._language: str = language
        self._cache: dict[str, dict[str, Any]] = {}  # lang -> flattened keys
        self._loaded: set[str] = set()

    @classmethod
    def get_instance(cls, language: str | None = None) -> I18N:
        """Get or create the global I18N instance."""
        if cls._instance is None:
            cls._instance = cls(language or DEFAULT_LANGUAGE)
        elif language and language != cls._instance._language:
            cls._instance.set_language(language)
        return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        """Reset the global instance (for testing)."""
        cls._instance = None

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    @property
    def language(self) -> str:
        return self._language

    def set_language(self, lang: str) -> None:
        """Switch language. Loads the locale file if not cached yet."""
        if lang not in SUPPORTED_LANGUAGES:
            logger.warning("Unsupported language '%s', falling back to '%s'", lang, DEFAULT_LANGUAGE)
            lang = DEFAULT_LANGUAGE
        self._language = lang
        self._ensure_loaded(lang)

    def t(self, key: str, **kwargs: Any) -> str:
        """Translate a key to the current language.

        Args:
            key: Dot-separated key, e.g. "tui.welcome" or "errors.not_found".
            **kwargs: Format substitutions using str.format().

        Returns:
            Translated string, or the key itself if not found.
        """
        self._ensure_loaded(self._language)
        cache = self._cache.get(self._language, {})
        template = cache.get(key)
        if template is None:
            # Fallback to English
            if self._language != DEFAULT_LANGUAGE:
                self._ensure_loaded(DEFAULT_LANGUAGE)
                template = self._cache.get(DEFAULT_LANGUAGE, {}).get(key)
            if template is None:
                logger.debug("Missing i18n key: %s (lang=%s)", key, self._language)
                return key

        if isinstance(template, str) and kwargs:
            try:
                return template.format(**kwargs)
            except (KeyError, IndexError):
                return template
        return str(template)

    def get_language_names(self) -> dict[str, str]:
        """Return {code: display_name} for supported languages."""
        return {
            "en": "English",
            "zh-CN": "简体中文",
            "ja": "日本語",
        }

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    def _ensure_loaded(self, lang: str) -> None:
        if lang in self._loaded:
            return
        self._load_locale(lang)
        self._loaded.add(lang)

    def _load_locale(self, lang: str) -> None:
        """Load a locale YAML file into the cache."""
        data: dict[str, Any] = {}

        # Try builtin first, then user dir
        for base_dir in (_LOCALES_DIR_BUILTIN, _LOCALES_DIR_USER):
            path = base_dir / f"{lang}.yaml"
            if path.exists():
                try:
                    with open(path, encoding="utf-8") as f:
                        loaded = yaml.safe_load(f)
                        if isinstance(loaded, dict):
                            data = loaded
                except Exception as e:
                    logger.error("Failed to load locale %s from %s: %s", lang, path, e)
                break

        if not data:
            logger.warning("No locale data found for '%s'", lang)

        # Flatten nested dict into dot-separated keys
        self._cache[lang] = {}
        self._flatten(data, prefix="", target=self._cache[lang])

    @staticmethod
    def _flatten(d: dict, prefix: str, target: dict) -> None:
        for k, v in d.items():
            full_key = f"{prefix}.{k}" if prefix else k
            if isinstance(v, dict):
                I18N._flatten(v, full_key, target)
            else:
                target[full_key] = str(v) if v is not None else ""


# ------------------------------------------------------------------
# Convenience function for one-off translations
# ------------------------------------------------------------------

def t(key: str, **kwargs: Any) -> str:
    """Shortcut: translate a key using the global I18N instance."""
    return I18N.get_instance().t(key, **kwargs)
