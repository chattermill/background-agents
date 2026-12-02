#!/usr/bin/env python3
"""A scripted stand-in for ``agy`` speaking the slice of ACP the harness uses.

``acp --login`` prints a consent URL, reads a code and saves a credential
(code ``bad-code-...`` is refused). ``acp`` serves initialize/authenticate/
session/* over stdio. ``authenticate`` fails without a saved credential, and
``gemini-4-neon`` is refused as a model, like a free-tier account.
"""

import json
import os
import sys
import threading
import time
from pathlib import Path

ARGS = sys.argv[1:]
GEMINI_DIR = Path(ARGS[ARGS.index("--gemini-dir") + 1])
CREDENTIAL = GEMINI_DIR / "antigravity-cli" / "antigravity-oauth-token"
LOG = os.environ.get("FAKE_AGY_LOG")
# Session ids survive a restart, as agy's conversations do under --gemini-dir.
SESSIONS = GEMINI_DIR / "fake-sessions.json"


def stored_sessions():
    return json.loads(SESSIONS.read_text()) if SESSIONS.is_file() else []


def record(entry):
    if LOG:
        with open(LOG, "a") as handle:
            handle.write(json.dumps(entry) + "\n")


def login():
    print("Open this link in a browser to log in with Google:\n")
    print("  https://accounts.google.com/o/oauth2/auth?client_id=fake&state=abc\n")
    print("Then paste the authorization code, or the full URL of the page you land on:")
    sys.stdout.flush()
    code = sys.stdin.readline().strip()
    if not code or code.startswith("bad-code"):
        print("login failed: invalid_grant")
        return 1
    CREDENTIAL.parent.mkdir(parents=True, exist_ok=True)
    CREDENTIAL.write_text(
        json.dumps(
            {
                "token": {"access_token": "a", "refresh_token": f"r-{code}", "expiry": "x"},
                "auth_method": "personal",
                "id_token_email": "user@example.com",
            }
        )
    )
    print("Logged in as user@example.com.")
    return 0


def send(frame):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", **frame}) + "\n")
    sys.stdout.flush()


def serve():
    sessions = {}
    cancelled = threading.Event()

    def update(session_id, payload):
        send(
            {
                "method": "session/update",
                "params": {"sessionId": session_id, "update": payload},
            }
        )

    def run_prompt(frame):
        params = frame["params"]
        sid = params["sessionId"]
        text = params["prompt"][0]["text"]
        cancelled.clear()
        update(sid, {"sessionUpdate": "session_info_update", "title": "Fake title"})
        if "slow" in text:
            for _ in range(100):
                if cancelled.is_set():
                    send({"id": frame["id"], "result": {"stopReason": "cancelled"}})
                    return
                time.sleep(0.05)
        if "tool" in text:
            call = {
                "toolCallId": "c1",
                "name": "run_command",
                "kind": "execute",
                "rawInput": {"CommandLine": "echo hi", "toolSummary": "x"},
            }
            update(sid, {"sessionUpdate": "tool_call", "status": "in_progress", **call})
            update(
                sid,
                {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "c1",
                    "status": "completed",
                    "rawOutput": {"output": "hi\n", "exit_code": 0},
                },
            )
            update(
                sid,
                {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "c2",
                    "name": "mcp_oi_memory_read",
                    "kind": "other",
                    "status": "completed",
                    "rawInput": {},
                    "content": [{"type": "content", "content": {"type": "text", "text": "mem"}}],
                },
            )
        for chunk in ("Hello", " from ", sessions[sid]["model"]):
            update(
                sid,
                {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": chunk},
                },
            )
        send(
            {
                "id": frame["id"],
                "result": {
                    "stopReason": "end_turn",
                    "usage": {
                        "inputTokens": 10,
                        "outputTokens": 5,
                        "cachedReadTokens": 2,
                        "cachedWriteTokens": 0,
                        "thoughtTokens": 3,
                        "totalTokens": 20,
                    },
                },
            }
        )

    for line in sys.stdin:
        frame = json.loads(line)
        record(
            {
                "method": frame.get("method"),
                "params": frame.get("params"),
                "jsonrpc": frame.get("jsonrpc"),
            }
        )
        method, fid = frame.get("method"), frame.get("id")
        if method == "initialize":
            send(
                {
                    "id": fid,
                    "result": {"protocolVersion": 1, "authMethods": [{"id": "oauth-personal"}]},
                }
            )
        elif method == "authenticate":
            if CREDENTIAL.is_file():
                tier = {"name": "Fake Tier", "id": "free-tier"}
                send({"id": fid, "result": {"_meta": {"antigravity": {"tier": tier}}}})
            else:
                send({"id": fid, "error": {"code": -32603, "message": "No browser"}})
        elif method == "session/new":
            if not CREDENTIAL.is_file():
                send({"id": fid, "error": {"code": -32000, "message": "Authentication required"}})
                continue
            known = stored_sessions()
            sid = f"s{len(known) + 1}"
            SESSIONS.write_text(json.dumps([*known, sid]))
            sessions[sid] = {"model": "gemini-4-hydrogen"}
            send({"id": fid, "result": {"sessionId": sid}})
        elif method == "session/resume":
            sid = frame["params"]["sessionId"]
            if sid in sessions or sid in stored_sessions() or sid == "persisted":
                sessions.setdefault(sid, {"model": "gemini-4-hydrogen"})
                send({"id": fid, "result": {"sessionId": sid}})
            else:
                send({"id": fid, "error": {"code": -32603, "message": "Failed to read session"}})
        elif method == "session/set_config_option":
            params = frame["params"]
            if params["configId"] == "model" and params["value"] == "gemini-4-neon":
                send({"id": fid, "error": {"code": -32602, "message": "Unknown model ID"}})
                continue
            if params["configId"] == "model":
                sessions[params["sessionId"]]["model"] = params["value"]
            send({"id": fid, "result": {"configOptions": []}})
        elif method == "session/prompt":
            threading.Thread(target=run_prompt, args=(frame,), daemon=True).start()
        elif method == "session/cancel":
            cancelled.set()
        elif fid is not None:
            send({"id": fid, "error": {"code": -32601, "message": "unknown"}})


if __name__ == "__main__":
    sys.exit(login() if "--login" in ARGS else serve())
