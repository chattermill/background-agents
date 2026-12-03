"""Native launch configuration for the Antigravity CLI (``agy``) and session MCP translation.

The harness runs the unmodified ``agy`` binary through its Agent Client
Protocol server. Antigravity keeps its own state, including the saved Google
sign-in, under the directory passed as ``--gemini-dir``; the runtime points it
at a per-sandbox directory outside every repository.
"""

from __future__ import annotations

import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ...constants import REPO_MANIFEST_FILE_PATH
from ...managed_mcp import managed_marker
from ..base import HarnessStartError
from ..tools import OI_TOOL_SERVER_NAME

AGY_VERSION = "1.5.21"
# The image's pinned install, never a /usr/local/bin link: a substrate may
# re-link its own coding agents there at boot.
AGY_BINARY = "/opt/openinspect/antigravity/agy"
# The ACP sign-in method for a personal Google account (Google AI subscription).
PERSONAL_AUTH_METHOD = "oauth-personal"
# Where agy saves the personal sign-in, relative to ``--gemini-dir``.
CREDENTIAL_RELATIVE_PATH = Path("antigravity-cli") / "antigravity-oauth-token"
# Variables that would route agy (or a tool it starts) to pay-per-token Gemini
# or Google Cloud credentials instead of the user's subscription.
_STRIPPED_PREFIXES = ("GEMINI_", "GOOGLE_", "ANTIGRAVITY_", "OI_MCP_")


def credential_path(gemini_dir: Path) -> Path:
    return gemini_dir / CREDENTIAL_RELATIVE_PATH


def skills_dir(gemini_dir: Path) -> Path:
    """Where agy discovers user skills (``<gemini-dir>/config/skills/<name>/SKILL.md``)."""
    return gemini_dir / "config" / "skills"


def clean_agy_env(parent: Mapping[str, str]) -> dict[str, str]:
    """The environment agy runs in: the sandbox's, minus other Google credential routes."""
    return {key: value for key, value in parent.items() if not key.startswith(_STRIPPED_PREFIXES)}


def launch_arguments(gemini_dir: Path) -> tuple[str, ...]:
    """Arguments after the binary for the ACP server.

    The sandbox is the permission boundary, as for the other harnesses, so
    agy runs without interactive tool approval.

    No ``--process-per-session``: Google's ACP page calls it required for HTTP
    MCP servers the client configures, but agy 1.5.23 connected to and called a
    client-configured HTTP MCP server without it. The flag moves each session
    into its own worker process, so adopt it only with a test against agy.
    """
    return (
        "acp",
        "--disable-telemetry",
        "--dangerously-skip-permissions",
        "--gemini-dir",
        str(gemini_dir),
    )


def login_arguments(gemini_dir: Path) -> tuple[str, ...]:
    """Arguments for agy's own terminal sign-in, which saves the credential and exits."""
    return ("acp", "--login", "--disable-telemetry", "--gemini-dir", str(gemini_dir))


def oi_mcp_server(
    *,
    session_id: str,
    has_repository: bool,
    control_plane_url: str,
    auth_token: str,
    slack_notify_enabled: bool,
) -> dict[str, Any]:
    """The Open Inspect tools, served to agy as the stdio MCP server ``oi``.

    The same server OpenCode runs (``oi_mcp_server.py``); agy exposes its tools
    to the model as ``mcp_oi_<tool>``.
    """
    args = [
        "-m",
        "sandbox_runtime.harness.oi_mcp_server",
        "--session-id",
        session_id,
        "--repo-manifest",
        REPO_MANIFEST_FILE_PATH,
    ]
    if has_repository:
        args.append("--has-repository")
    env = [
        {"name": "CONTROL_PLANE_URL", "value": control_plane_url},
        {"name": "SANDBOX_AUTH_TOKEN", "value": auth_token},
        {
            "name": "AGENT_SLACK_NOTIFY_ENABLED",
            "value": "true" if slack_notify_enabled else "false",
        },
    ]
    return {"name": OI_TOOL_SERVER_NAME, "command": sys.executable, "args": args, "env": env}


def _pairs(values: Mapping[str, str]) -> list[dict[str, str]]:
    return [{"name": key, "value": value} for key, value in values.items()]


def mcp_configuration(servers: tuple[Mapping[str, Any], ...]) -> list[dict[str, Any]]:
    """Translate session MCP settings to ACP ``mcpServers`` entries.

    Personal (user OAuth) servers are skipped: ACP binds MCP servers once per
    session, so a per-turn grant could outlive its turn. Configured
    credentials are sandbox-scoped, as for the other harnesses; never log them.
    """
    result: list[dict[str, Any]] = []
    names: set[str] = set()
    for index, server in enumerate(servers):
        if server.get("enabled") is False:
            continue
        marker = managed_marker(server)
        if marker and marker["auth_mode"] == "user_oauth":
            continue
        name = str(server.get("name") or f"external-{index}")
        if name == OI_TOOL_SERVER_NAME or name in names:
            raise HarnessStartError(
                "MCP server name conflicts with a reserved or duplicate namespace"
            )
        for field in ("environment", "env", "headers"):
            values = server.get(field)
            if values is not None and (
                not isinstance(values, Mapping)
                or not all(isinstance(k, str) and isinstance(v, str) for k, v in values.items())
            ):
                raise HarnessStartError("Invalid MCP environment or headers")
        command = server.get("command")
        if server.get("type") == "local" or command:
            if (
                not isinstance(command, list)
                or not command
                or not all(isinstance(x, str) for x in command)
            ):
                raise HarnessStartError("Local MCP server requires a command array")
            environment = server.get("env") or server.get("environment") or {}
            entry: dict[str, Any] = {
                "name": name,
                "command": command[0],
                "args": command[1:],
                "env": _pairs(environment),
            }
        else:
            url = server.get("url")
            if not isinstance(url, str) or not url.strip():
                raise HarnessStartError("Remote MCP server requires a URL")
            parsed = urlsplit(url)
            if parsed.username or parsed.password or parsed.query or parsed.fragment:
                raise HarnessStartError(
                    "Credential-bearing MCP URLs are not supported by the Antigravity harness"
                )
            headers = (
                server.get("headers") if marker else server.get("headers") or server.get("env")
            ) or {}
            entry = {"type": "http", "name": name, "url": url, "headers": _pairs(headers)}
        names.add(name)
        result.append(entry)
    return result
