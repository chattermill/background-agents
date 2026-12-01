"""Agent Client Protocol transport for agy.

ACP is JSON-RPC 2.0 over newline-delimited stdio, the same framing the Codex
app-server uses, so the bounded Codex transport (frame and backlog caps, no
retries, no logging of frames, subreaper containment) is reused unchanged and
only the ``jsonrpc`` member every ACP frame carries is added here.
"""

from __future__ import annotations

from typing import Any

from ..codex.client import CodexClient, CodexRpcError, CodexTransportError

AcpRpcError = CodexRpcError
AcpTransportError = CodexTransportError


class AcpClient(CodexClient):
    async def _write(self, frame: dict[str, Any]) -> None:
        await super()._write({"jsonrpc": "2.0", **frame})


__all__ = ["AcpClient", "AcpRpcError", "AcpTransportError"]
