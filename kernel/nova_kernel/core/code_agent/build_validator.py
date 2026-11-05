"""Build validation after code edits.

设计要点：构建校验必须区分三种结果，不能只有 True/False。
- 通过：真的跑了构建，且成功
- 失败：真的跑了构建，且失败（附错误，供模型自修复）
- 无法校验：没有对应校验器 / 构建工具未安装 —— 此时绝不能说"通过"，
  否则 agent 会认为改动没问题，把错误代码直接交给用户。
"""
import os
import subprocess
import sys
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass
from enum import Enum
from typing import Optional

from ._shell import decode_output, run_capture, tool_absent


class BuildSystem(Enum):
    PYTHON = "python"
    NODE = "node"
    GO = "go"
    RUST = "rust"
    JAVA_MAVEN = "java_maven"
    JAVA_GRADLE = "java_gradle"
    CMAKE = "cmake"
    MAKEFILE = "makefile"
    CUSTOM = "custom"


@dataclass
class BuildResult:
    success: bool
    output: str = ""
    error_message: str = ""
    build_system: str = ""
    duration: float = 0.0
    # False 表示"没有真正校验"，success=True 只代表没发现问题，不代表通过
    validated: bool = True

    def to_dict(self) -> dict:
        return {
            "success": self.success,
            "validated": self.validated,
            "output": self.output[:2000],
            "error_message": self.error_message[:1000],
            "build_system": self.build_system,
            "duration": self.duration
        }


class BuildValidatorBase(ABC):
    """Base class for build validators."""

    @abstractmethod
    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        ...

    def _run_command(self, cmd: str, cwd: str, timeout: int = 120) -> tuple[int, str, str]:
        return run_capture(cmd, cwd=cwd, timeout=timeout)

    @staticmethod
    def _tool_absent(rc: int, out: str, err: str) -> bool:
        """判断失败是不是因为构建工具根本没装，而不是代码有问题。"""
        return tool_absent(rc, out, err)


class PythonBuildValidator(BuildValidatorBase):
    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        start = time.time()
        py_files = [f for f in modified_files if f.endswith((".py", ".pyw"))]
        if not py_files:
            return BuildResult(True, "无 Python 文件需要校验", build_system="python")

        missing = []
        for f in py_files:
            p = f if os.path.isabs(f) else os.path.join(cwd, f)
            if not os.path.exists(p):
                missing.append(f)
        if missing:
            return BuildResult(False, "", f"文件不存在: {', '.join(missing)}",
                               "python", time.time() - start)

        # 用当前解释器，不假定 python3 存在（Windows 上通常没有该命令）
        errors = []
        for f in py_files:
            rc, out, err = self._run_command(
                f'"{sys.executable}" -m py_compile "{f}"', cwd, timeout=60
            )
            if rc != 0:
                errors.append(f"{f}: {err or out}")

        if errors:
            return BuildResult(False, "\n".join(errors), "\n".join(errors),
                               "python", time.time() - start)

        # mypy 是可选的：没装就跳过，绝不能因为"没装 mypy"判定构建失败
        quoted = " ".join(f'"{f}"' for f in py_files)
        rc, out, err = self._run_command(
            f'"{sys.executable}" -m mypy --ignore-missing-imports {quoted}', cwd, timeout=90
        )
        if rc != 0 and "no module named mypy" not in f"{out}{err}".lower():
            return BuildResult(False, out, err, "python", time.time() - start)

        return BuildResult(True, "Python 语法检查通过", build_system="python",
                           duration=time.time() - start)


class NodeBuildValidator(BuildValidatorBase):
    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        start = time.time()
        if not os.path.exists(os.path.join(cwd, "package.json")):
            return BuildResult(True, "无 package.json，跳过", build_system="node",
                               validated=False)

        if os.path.exists(os.path.join(cwd, "tsconfig.json")):
            # --no-install：禁止 npx 现场联网装 typescript，否则会静默卡住几分钟
            rc, out, err = self._run_command("npx --no-install tsc --noEmit", cwd, timeout=180)
            if self._tool_absent(rc, out, err):
                return BuildResult(True, "tsc 不可用，跳过类型检查", "tsc 未安装",
                                   "node", time.time() - start, validated=False)
            if rc != 0:
                return BuildResult(False, out, err, "node", time.time() - start)

        return BuildResult(True, "Node 检查通过", build_system="node",
                           duration=time.time() - start)


class GoBuildValidator(BuildValidatorBase):
    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        start = time.time()
        rc, out, err = self._run_command("go vet ./...", cwd, timeout=180)
        if self._tool_absent(rc, out, err):
            return BuildResult(True, "go 不可用，跳过", "go 未安装", "go",
                               time.time() - start, validated=False)
        if rc != 0:
            return BuildResult(False, out, err, "go", time.time() - start)
        return BuildResult(True, "Go vet 通过", build_system="go", duration=time.time() - start)


class RustBuildValidator(BuildValidatorBase):
    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        start = time.time()
        rc, out, err = self._run_command("cargo check", cwd, timeout=300)
        if self._tool_absent(rc, out, err):
            return BuildResult(True, "cargo 不可用，跳过", "cargo 未安装", "rust",
                               time.time() - start, validated=False)
        if rc != 0:
            return BuildResult(False, out, err, "rust", time.time() - start)
        return BuildResult(True, "Cargo check 通过", build_system="rust",
                           duration=time.time() - start)


class MavenBuildValidator(BuildValidatorBase):
    """Java/Maven：只编译不跑测试，避免单测耗时把 agent 卡死。"""

    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        start = time.time()
        cmd = "mvn -q -B compile -Dmaven.test.skip=true"
        rc, out, err = self._run_command(cmd, cwd, timeout=300)
        if self._tool_absent(rc, out, err):
            return BuildResult(True, "mvn 不可用，跳过构建校验", "mvn 未安装",
                               "java_maven", time.time() - start, validated=False)
        if rc != 0:
            return BuildResult(False, out, err, "java_maven", time.time() - start)
        return BuildResult(True, "Maven 编译通过", build_system="java_maven",
                           duration=time.time() - start)


class GradleBuildValidator(BuildValidatorBase):
    """Java/Gradle：优先用项目自带 wrapper，保证版本一致。"""

    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        start = time.time()
        if os.path.exists(os.path.join(cwd, "gradlew.bat")):
            cmd = "gradlew.bat compileJava -q"
        elif os.path.exists(os.path.join(cwd, "gradlew")):
            cmd = "sh gradlew compileJava -q"
        else:
            cmd = "gradle compileJava -q"

        rc, out, err = self._run_command(cmd, cwd, timeout=300)
        if self._tool_absent(rc, out, err):
            return BuildResult(True, "gradle 不可用，跳过构建校验", "gradle 未安装",
                               "java_gradle", time.time() - start, validated=False)
        if rc != 0:
            return BuildResult(False, out, err, "java_gradle", time.time() - start)
        return BuildResult(True, "Gradle 编译通过", build_system="java_gradle",
                           duration=time.time() - start)


class MakeBuildValidator(BuildValidatorBase):
    def validate(self, modified_files: list[str], cwd: str) -> BuildResult:
        start = time.time()
        rc, out, err = self._run_command("make -n", cwd, timeout=60)
        if self._tool_absent(rc, out, err):
            return BuildResult(True, "make 不可用，跳过", "make 未安装", "makefile",
                               time.time() - start, validated=False)
        if rc != 0:
            return BuildResult(False, out, err, "makefile", time.time() - start)
        return BuildResult(True, "Makefile 语法检查通过", build_system="makefile",
                           duration=time.time() - start)


class BuildSystemDetector:
    """Detect build system from project files."""

    @staticmethod
    def detect(cwd: str) -> BuildSystem:
        files = os.listdir(cwd) if os.path.isdir(cwd) else []
        # Java 项目特征最强，优先判定：一个 Java 仓库根目录常带前端 package.json，
        # 若按 package.json 先判会误判成 Node 项目
        if "pom.xml" in files:
            return BuildSystem.JAVA_MAVEN
        if "build.gradle" in files or "build.gradle.kts" in files:
            return BuildSystem.JAVA_GRADLE
        if "Cargo.toml" in files:
            return BuildSystem.RUST
        if "go.mod" in files:
            return BuildSystem.GO
        if "CMakeLists.txt" in files:
            return BuildSystem.CMAKE
        if "Makefile" in files or "makefile" in files:
            return BuildSystem.MAKEFILE
        if "package.json" in files:
            return BuildSystem.NODE
        for f in files:
            if f.endswith(".py"):
                return BuildSystem.PYTHON
        return BuildSystem.PYTHON


# Validator registry
VALIDATORS: dict[BuildSystem, type[BuildValidatorBase]] = {
    BuildSystem.PYTHON: PythonBuildValidator,
    BuildSystem.NODE: NodeBuildValidator,
    BuildSystem.GO: GoBuildValidator,
    BuildSystem.RUST: RustBuildValidator,
    BuildSystem.JAVA_MAVEN: MavenBuildValidator,
    BuildSystem.JAVA_GRADLE: GradleBuildValidator,
    BuildSystem.MAKEFILE: MakeBuildValidator,
}


class BuildValidationManager:
    """Orchestrates build validation after code edits."""

    def __init__(self, enabled: bool = True):
        self.enabled = enabled
        self._validator: Optional[BuildValidatorBase] = None
        self._build_system: Optional[BuildSystem] = None

    def validate_build_after_edit(self, modified_files: list[str], cwd: str = ".") -> BuildResult:
        """Validate build after code edits."""
        if not self.enabled:
            return BuildResult(True, "构建校验已关闭", validated=False)

        if not self._build_system:
            self._build_system = BuildSystemDetector.detect(cwd)

        validator_cls = VALIDATORS.get(self._build_system)
        if not validator_cls:
            # 关键：没有校验器时必须标记为"未校验"，不能返回 success 就让上层以为通过
            return BuildResult(
                True,
                f"没有 {self._build_system.value} 对应的校验器，本次未校验",
                build_system=self._build_system.value,
                validated=False,
            )

        if not self._validator:
            self._validator = validator_cls()

        result = self._validator.validate(modified_files, cwd)
        result.build_system = self._build_system.value
        return result

    def get_build_error_prompt(self, result: BuildResult) -> str:
        """Generate a prompt for LLM self-repair on build failure."""
        if result.success:
            return ""
        return (
            f"Build validation failed ({result.build_system}):\n"
            f"```\n{result.error_message[:2000]}\n```\n"
            f"Please fix the build errors and try again."
        )
