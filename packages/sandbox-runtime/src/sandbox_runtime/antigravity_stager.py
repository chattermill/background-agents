"""Supervisor half of the Antigravity harness: staging only, no resident process.

``AntigravityStager`` conforms to ``HarnessProcessOwner`` like the Codex
stager: the ``agy acp`` process is spawned later by the bridge, so ``start()``
only prepares what the child will see:

- a per-sandbox state directory outside every repository, passed to agy as
  ``--gemini-dir`` (agy keeps its conversations and the saved sign-in there);
- the bundled skills under ``<state dir>/config/skills``, where agy discovers
  them (managed skills land in the same tree);
- the standalone bin scripts the agent calls from its shell;
- the JSON handoff (``ANTIGRAVITY_HARNESS_FILE_PATH``) with the workdir and
  state dir. MCP configuration, which can hold credentials, reaches the bridge
  through its own ``SESSION_CONFIG`` and is never written here.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from .constants import ANTIGRAVITY_HARNESS_FILE_PATH
from .harness_stager import BUNDLED_SKILLS_PATH, HarnessHandoff, HarnessStager

if TYPE_CHECKING:
    from .mcp_packages import McpPackageInstaller
    from .runtime_config import AntigravityStagerConfig


DEFAULT_ANTIGRAVITY_STATE_DIR_NAME = ".openinspect/antigravity"


def resolve_antigravity_state_dir() -> Path:
    """Per-sandbox ``--gemini-dir``: outside every repository, private to the sandbox user."""
    return Path.home() / DEFAULT_ANTIGRAVITY_STATE_DIR_NAME


class AntigravityHarnessHandoff(HarnessHandoff):
    default_path = Path(ANTIGRAVITY_HARNESS_FILE_PATH)


class AntigravityStager(HarnessStager):
    """``HarnessProcessOwner`` for the Antigravity harness; ``exit_code()`` is always ``None``."""

    def __init__(
        self,
        config: AntigravityStagerConfig,
        log: Any,
        *,
        mcp_packages: McpPackageInstaller,
        config_dir: Path | None = None,
        bundled_skills_path: Path = BUNDLED_SKILLS_PATH,
        handoff_path: Path = Path(ANTIGRAVITY_HARNESS_FILE_PATH),
    ) -> None:
        super().__init__(
            config,
            log,
            config_dir=config_dir or resolve_antigravity_state_dir(),
            bundled_skills_path=bundled_skills_path,
            handoff_path=handoff_path,
            mcp_packages=mcp_packages,
            log_prefix="antigravity",
        )

    @property
    def skills_dir(self) -> Path:
        # Imported here: the harness package imports this module's handoff
        # class, so a module-level import is circular when this module loads first.
        from .harness.antigravity.env import skills_dir

        return skills_dir(self.config_dir)

    def _prepare_config_dir(self) -> None:
        self.config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.config_dir.chmod(0o700)
