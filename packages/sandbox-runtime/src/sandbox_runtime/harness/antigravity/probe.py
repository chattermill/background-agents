"""Credential-free installed-image handshake and containment probe for agy."""

from __future__ import annotations

import asyncio
import os
import sys
import tempfile
from pathlib import Path

from ..codex.probe import ProbeClient
from .client import AcpClient
from .env import AGY_BINARY, PERSONAL_AUTH_METHOD, clean_agy_env, credential_path, launch_arguments


class AcpProbeClient(ProbeClient, AcpClient):
    pass


async def probe() -> None:
    with tempfile.TemporaryDirectory(prefix="oi-agy-smoke-") as directory:
        state = Path(directory) / "state"
        state.mkdir(mode=0o700)
        client = AcpProbeClient(
            command=(
                sys.executable,
                str(Path(__file__).parent.parent / "codex" / "process.py"),
                AGY_BINARY,
                *launch_arguments(state),
            ),
            cwd=Path(directory),
            env=clean_agy_env({"PATH": os.environ["PATH"], "HOME": directory}),
            containment_owner=True,
        )
        try:
            await client.open()
            result = await client.request(
                "initialize",
                {"protocolVersion": 1, "clientCapabilities": {}},
                timeout_seconds=20,
            )
            methods = {method.get("id") for method in result.get("authMethods", [])}
            if PERSONAL_AUTH_METHOD not in methods:
                raise RuntimeError("agy no longer offers personal Google sign-in over ACP")
        finally:
            if not await client.close(timeout_seconds=5):
                raise RuntimeError(
                    "Antigravity image probe did not confirm process containment: "
                    f"owner_exit={client._process.returncode if client._process else None}; "
                    f"{client.diagnostics.decode(errors='replace')}"
                )
        assert not credential_path(state).exists()


if __name__ == "__main__":
    asyncio.run(probe())
