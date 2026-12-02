"""Project ACP ``session/update`` notifications onto runtime-neutral bridge events."""

from __future__ import annotations

import json
import time
import uuid
from typing import Any

from ..tools import OI_TOOL_SERVER_NAME

TEXT_UPDATE_INTERVAL_SECONDS = 0.1
MAX_TEXT_CHARS = 512 * 1024
TEXT_TRUNCATION_NOTICE = "\n\n[Response exceeds the display limit; remaining text omitted.]"
MAX_TOOL_OUTPUT_CHARS = 64 * 1024
TURN_FAILED_MESSAGE = "Antigravity could not complete the turn"

# Native tool names onto the bridge's canonical names (see the web tool formatters).
_TOOL_NAMES = {
    "run_command": "bash",
    "send_command_input": "bash",
    "view_file": "read",
    "view_file_outline": "read",
    "view_code_item": "read",
    "write_to_file": "write",
    "replace_file_content": "edit",
    "multi_replace_file_content": "edit",
    "edit_file": "edit",
    "apply_patch": "apply_patch",
    "grep_search": "grep",
    "find_by_name": "glob",
    "list_dir": "list",
    "read_url_content": "webfetch",
    "search_web": "websearch",
    "invoke_subagent": "task",
    "browser_subagent": "task",
}
# ACP tool kinds, for native tools the table does not name.
_KIND_NAMES = {
    "execute": "bash",
    "read": "read",
    "edit": "edit",
    "delete": "edit",
    "move": "edit",
    "search": "grep",
    "fetch": "webfetch",
}
# Native argument names onto the ones the formatters read.
_ARG_ALIASES = {
    "CommandLine": "command",
    "AbsolutePath": "filePath",
    "TargetFile": "filePath",
    "File": "filePath",
    "Path": "filePath",
    "DirectoryPath": "path",
    "SearchPath": "path",
    "SearchDirectory": "path",
    "Query": "query",
    "Pattern": "pattern",
    "Url": "url",
}
_STATUS = {"pending": "running", "in_progress": "running", "completed": "completed"}
_OI_PREFIX = f"mcp_{OI_TOOL_SERVER_NAME}_"


def canonical_tool_name(name: str, kind: str | None) -> str:
    if name.startswith(_OI_PREFIX):
        return name.removeprefix(_OI_PREFIX)
    if name in _TOOL_NAMES:
        return _TOOL_NAMES[name]
    if name.startswith("mcp_"):
        return name
    return _KIND_NAMES.get(kind or "", name or "tool")


def _args(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    args = {key: value for key, value in raw.items() if key != "toolSummary"}
    for native, alias in _ARG_ALIASES.items():
        if native in args and alias not in args:
            args[alias] = args[native]
    return args


def _text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if value is None:
        return ""
    if isinstance(value, dict) and isinstance(output := value.get("output"), str):
        return output
    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        return str(value)


def _tool_output(update: dict[str, Any]) -> str:
    parts: list[str] = []
    for item in update.get("content") or ():
        if not isinstance(item, dict):
            continue
        inner = item.get("content")
        if isinstance(inner, dict) and inner.get("type") == "text":
            parts.append(str(inner.get("text") or ""))
        elif item.get("type") == "diff":
            parts.append(f"{item.get('path', '')}\n{item.get('newText', '')}")
    text = "\n".join(part for part in parts if part) or _text(update.get("rawOutput"))
    return text[:MAX_TOOL_OUTPUT_CHARS]


class AcpTurnEvents:
    """Per-prompt projection state. Text events carry the cumulative reply, throttled."""

    def __init__(self, message_id: str, model: str) -> None:
        self.message_id = message_id
        self.model = model
        self.step_id = f"agy-{uuid.uuid4().hex}"
        self._text: list[str] = []
        self._text_length = 0
        self._text_truncated = False
        self._text_dirty = False
        self._last_text: str | None = None
        self._last_text_at: float | None = None
        self._tools: dict[str, dict[str, Any]] = {}
        self.title: str | None = None

    def start(self) -> dict[str, Any]:
        return {
            "type": "step_start",
            "messageId": self.message_id,
            "stepId": self.step_id,
            "model": f"google/{self.model}",
        }

    def accept(self, update: Any) -> list[dict[str, Any]]:
        if not isinstance(update, dict):
            return []
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            content = update.get("content")
            if isinstance(content, dict) and content.get("type") == "text":
                self._append(str(content.get("text") or ""))
            return self._text_event()
        if kind in {"tool_call", "tool_call_update"}:
            return [*self._text_event(force=True), *self._tool_event(update)]
        if kind == "session_info_update":
            title = update.get("title")
            if isinstance(title, str) and title.strip() and title != self.title:
                self.title = title
                return [{"type": "session_title", "title": title}]
        return []

    def append_notice(self, text: str) -> list[dict[str, Any]]:
        """Add runtime-authored text (sign-in instructions) to the reply."""
        self._append(text)
        return self._text_event(force=True)

    def finish(self, result: Any) -> list[dict[str, Any]]:
        events = self._text_event(force=True)
        usage = result.get("usage") if isinstance(result, dict) else None
        reason = result.get("stopReason") if isinstance(result, dict) else None
        tokens = _tokens(usage)
        events.append(
            {
                "type": "step_finish",
                "messageId": self.message_id,
                "stepId": self.step_id,
                "model": f"google/{self.model}",
                **({"tokens": tokens} if tokens is not None else {}),
                # Subscription usage has no per-token price: the cost is recorded as $0.
                "messageCostUsd": 0,
                "reason": reason if isinstance(reason, str) else "unknown",
            }
        )
        return events

    def _append(self, text: str) -> None:
        if not text or self._text_truncated:
            return
        remaining = MAX_TEXT_CHARS - self._text_length
        if len(text) > remaining:
            text = text[:remaining]
            self._text_truncated = True
        self._text.append(text)
        self._text_length += len(text)
        self._text_dirty = True

    def _text_event(self, *, force: bool = False) -> list[dict[str, Any]]:
        if not self._text_dirty:
            return []
        now = time.monotonic()
        if (
            not force
            and self._last_text_at is not None
            and now - self._last_text_at < TEXT_UPDATE_INTERVAL_SECONDS
        ):
            return []
        text = "".join(self._text)
        if self._text_truncated:
            text += TEXT_TRUNCATION_NOTICE
        self._text_dirty = False
        if text == self._last_text:
            return []
        self._last_text, self._last_text_at = text, now
        return [{"type": "token", "messageId": self.message_id, "content": text}]

    def _tool_event(self, update: dict[str, Any]) -> list[dict[str, Any]]:
        call_id = update.get("toolCallId")
        if not isinstance(call_id, str) or not call_id:
            return []
        # Updates may be sparse: carry forward what the first frame named.
        # A field an update omits keeps its last value; one it sends replaces it.
        known = self._tools.setdefault(call_id, {})
        for key in ("name", "kind", "rawInput", "args", "status", "content", "rawOutput"):
            if update.get(key) is not None:
                known[key] = update[key]
        status = known.get("status")
        bridge_status = "error" if status == "failed" else _STATUS.get(status or "", "running")
        return [
            {
                "type": "tool_call",
                "messageId": self.message_id,
                "callId": f"agy:{call_id}",
                "tool": canonical_tool_name(str(known.get("name") or ""), known.get("kind")),
                "args": _args(known.get("rawInput") or known.get("args")),
                "status": bridge_status,
                "output": _tool_output(known) if bridge_status != "running" else "",
            }
        ]


def _tokens(usage: Any) -> dict[str, Any] | None:
    if not isinstance(usage, dict):
        return None

    def count(key: str) -> int:
        value = usage.get(key)
        return value if type(value) is int and value >= 0 else 0

    return {
        "input": count("inputTokens"),
        "output": count("outputTokens"),
        "reasoning": count("thoughtTokens"),
        "cache": {"read": count("cachedReadTokens"), "write": count("cachedWriteTokens")},
        "total": count("totalTokens"),
    }
