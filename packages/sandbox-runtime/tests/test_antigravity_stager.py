"""Antigravity boot stages decisions and skills where agy finds them, never a credential."""

import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from sandbox_runtime.antigravity_stager import (
    AntigravityHarnessHandoff,
    AntigravityStager,
    resolve_antigravity_state_dir,
)
from sandbox_runtime.constants import BIN_INSTALL_DIR_ENV_VAR
from sandbox_runtime.credentials.provider_credential_client import (
    RuntimeCredentialClient,
    RuntimeCredentialDenied,
    RuntimeCredentialUnavailable,
)
from sandbox_runtime.entrypoint import harness_config_dir, managed_skills_destination
from sandbox_runtime.harness.antigravity.env import credential_path
from sandbox_runtime.harness.base import HarnessId
from sandbox_runtime.runtime_config import AntigravityStagerConfig


async def test_stages_private_handoff_and_skills_without_credentials(tmp_path, monkeypatch):
    monkeypatch.setenv(BIN_INSTALL_DIR_ENV_VAR, str(tmp_path / "bin"))
    workdir = tmp_path / "repo"
    workdir.mkdir()
    skills = tmp_path / "bundled" / "review"
    skills.mkdir(parents=True)
    (skills / "SKILL.md").write_text("# Review")
    servers = ({"name": "fixture", "url": "https://mcp.example", "headers": {"X": "secret"}},)
    stager = AntigravityStager(
        AntigravityStagerConfig(has_repository=True, mcp_servers=servers),
        MagicMock(),
        config_dir=tmp_path / "agy-state",
        bundled_skills_path=skills.parent,
        handoff_path=tmp_path / "handoff.json",
        mcp_packages=MagicMock(install=AsyncMock()),
    )
    await stager.start((), workdir)
    assert list(workdir.iterdir()) == []
    # agy discovers user skills under <gemini-dir>/config/skills.
    skill = stager.config_dir / "config" / "skills" / "review" / "SKILL.md"
    assert skill.read_text() == "# Review"
    handoff = AntigravityHarnessHandoff.read(tmp_path / "handoff.json")
    assert handoff == AntigravityHarnessHandoff(workdir, stager.config_dir, True)
    assert stager.config_dir.stat().st_mode & 0o777 == 0o700
    assert "secret" not in (tmp_path / "handoff.json").read_text()
    assert not credential_path(stager.config_dir).exists()
    assert stager.exit_code() is None


def test_boot_installs_managed_skills_and_memory_in_the_agy_state_dir(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    state = resolve_antigravity_state_dir()
    assert state == tmp_path / ".openinspect" / "antigravity"
    assert harness_config_dir(HarnessId.ANTIGRAVITY, None) == state
    assert managed_skills_destination(HarnessId.ANTIGRAVITY, None) == state / "config" / "skills"


def _client(handler) -> RuntimeCredentialClient:
    return RuntimeCredentialClient(
        control_plane_url="https://cp.example/",
        session_id="sess 1",
        sandbox_id="sbx",
        auth_token="token",
        log=MagicMock(),
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )


async def test_store_puts_the_secret_for_the_session_owner():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"accountId": "a", "email": "user@example.com"})

    await _client(handler).store("google", '{"token": {}}')
    (request,) = seen
    assert request.method == "PUT"
    assert str(request.url) == (
        "https://cp.example/sessions/sess%201/provider-auth/google/runtime-credential"
    )
    assert request.headers["Authorization"] == "Bearer token"
    assert request.headers["X-Sandbox-ID"] == "sbx"
    assert json.loads(request.content) == {"secret": '{"token": {}}'}


@pytest.mark.parametrize(
    "status,error",
    [
        (400, RuntimeCredentialDenied),
        (403, RuntimeCredentialDenied),
        (503, RuntimeCredentialUnavailable),
    ],
)
async def test_store_reports_refusals_and_outages(status, error):
    with pytest.raises(error):
        await _client(lambda _request: httpx.Response(status)).store("google", "{}")


def test_stager_imports_first_in_a_fresh_interpreter():
    # The entrypoint imports the stager before the harness package; a
    # module-level harness import there is circular and fails the boot.
    import subprocess
    import sys

    result = subprocess.run(
        [sys.executable, "-c", "import sandbox_runtime.antigravity_stager"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
