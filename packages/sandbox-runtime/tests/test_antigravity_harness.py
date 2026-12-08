"""Antigravity harness against a scripted ACP agent (``fake_agy.py``)."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from sandbox_runtime.credentials.provider_credential_client import (
    RuntimeCredential,
    RuntimeCredentialDenied,
    RuntimeCredentialUnavailable,
)
from sandbox_runtime.harness.antigravity import (
    CONTEXT_LOST_NOTICE,
    AntigravityHarness,
    AntigravityHarnessConfig,
    CredentialUnavailable,
)
from sandbox_runtime.harness.antigravity.client import AcpClient
from sandbox_runtime.harness.antigravity.env import (
    clean_agy_env,
    credential_path,
    mcp_configuration,
    oi_mcp_server,
)
from sandbox_runtime.harness.antigravity.events import AcpTurnEvents, canonical_tool_name
from sandbox_runtime.harness.antigravity.signin import looks_like_code
from sandbox_runtime.harness.base import HarnessPrompt, HarnessStartError, PromptLimits
from sandbox_runtime.managed_mcp import MANAGED_MCP_VERSION

FAKE_AGY = Path(__file__).with_name("fake_agy.py")
SECRET = json.dumps({"token": {"refresh_token": "stored"}, "id_token_email": "user@example.com"})


class FakeCredentials:
    def __init__(self, *, deny: bool = False, unavailable: bool = False) -> None:
        self.deny = deny
        self.unavailable = unavailable
        self.fetched: list[str] = []
        self.stored: list[tuple[str, str]] = []

    async def fetch(self, provider: str) -> RuntimeCredential:
        self.fetched.append(provider)
        if self.deny:
            raise RuntimeCredentialDenied("removed")
        if self.unavailable:
            raise RuntimeCredentialUnavailable("HTTP 503")
        return RuntimeCredential(
            kind="stored_provider_secret", secret=SECRET, credential_version=1, expires_at=None
        )

    async def store(self, provider: str, secret: str) -> None:
        self.stored.append((provider, secret))


def _factory(*, command, **kwargs):
    # Drop the Linux subreaper (python process.py) so the fake runs anywhere.
    return AcpClient(command=command[2:], **{**kwargs, "containment_owner": False})


@pytest.fixture
def agy(tmp_path):
    wrapper = tmp_path / "agy"
    wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{FAKE_AGY}" "$@"\n')
    wrapper.chmod(0o755)
    return wrapper


@pytest.fixture
def frames(tmp_path, monkeypatch):
    log = tmp_path / "frames.jsonl"
    monkeypatch.setenv("FAKE_AGY_LOG", str(log))

    def read():
        if not log.exists():
            return []
        return [json.loads(line) for line in log.read_text().splitlines()]

    return read


def _harness(tmp_path, agy, *, managed=True, credentials=None, **overrides):
    workdir = tmp_path / "work"
    workdir.mkdir(exist_ok=True)
    config = AntigravityHarnessConfig(
        workdir=workdir,
        state_dir=tmp_path / "state",
        default_model="google/gemini-4-hydrogen",
        oauth_managed=managed,
        oi_server=oi_mcp_server(
            session_id="sess",
            has_repository=True,
            control_plane_url="https://cp.example",
            auth_token="sandbox-token",
            slack_notify_enabled=False,
        ),
        binary=agy,
        **overrides,
    )
    return AntigravityHarness(
        config=config,
        log=MagicMock(),
        limits=PromptLimits(10, 60, 5),
        credential_client=credentials if credentials is not None else FakeCredentials(),
        client_factory=_factory,
        environ={**os.environ, "GEMINI_API_KEY": "must-not-leak"},
    )


async def _run(harness, text, message_id="m1", **kwargs):
    events: list[dict] = []

    async def emit(event):
        events.append(event)

    outcome = await harness.run_prompt(HarnessPrompt(message_id, text, **kwargs), emit)
    return outcome, events


def _text(events):
    tokens = [event["content"] for event in events if event["type"] == "token"]
    return tokens[-1] if tokens else ""


async def test_signed_in_turn_projects_reply_tools_title_and_usage(tmp_path, agy, frames):
    credentials = FakeCredentials()
    harness = _harness(tmp_path, agy, credentials=credentials)
    try:
        outcome, events = await _run(harness, "use a tool", model="google/gemini-4-carbon")
        _, later = await _run(harness, "again", "m2", model="google/gemini-4-carbon")
    finally:
        await harness.close()

    # A new process clears a flag a previous sandbox may have left set, once.
    assert events[0] == {"type": "sign_in_pending", "pending": False}
    assert not [event for event in later if event["type"] == "sign_in_pending"]
    events = events[1:]
    assert outcome.success and outcome.message_cost_usd == 0
    assert credentials.fetched == ["google"]
    path = credential_path(tmp_path / "state")
    assert path.read_text() == SECRET
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert events[0]["type"] == "step_start" and events[0]["model"] == "google/gemini-4-carbon"
    assert _text(events) == "Hello from gemini-4-carbon"
    assert {"type": "session_title", "title": "Fake title"} in events
    tools = [event for event in events if event["type"] == "tool_call"]
    bash = [event for event in tools if event["callId"] == "agy:c1"]
    assert [event["status"] for event in bash] == ["running", "completed"]
    assert bash[-1]["tool"] == "bash" and bash[-1]["args"]["command"] == "echo hi"
    assert bash[-1]["output"] == "hi\n"
    memory = next(event for event in tools if event["callId"] == "agy:c2")
    assert memory["tool"] == "memory_read" and memory["output"] == "mem"
    finish = events[-1]
    assert finish["type"] == "step_finish" and finish["reason"] == "end_turn"
    assert finish["tokens"] == {
        "input": 10,
        "output": 5,
        "reasoning": 3,
        "cache": {"read": 2, "write": 0},
        "total": 20,
    }

    sent = frames()
    assert all(frame["jsonrpc"] == "2.0" for frame in sent)
    new = next(frame for frame in sent if frame["method"] == "session/new")
    (oi,) = new["params"]["mcpServers"]
    assert oi["name"] == "oi" and "sandbox_runtime.harness.oi_mcp_server" in oi["args"]
    options = [frame["params"] for frame in sent if frame["method"] == "session/set_config_option"]
    assert options == [{"sessionId": "s1", "configId": "model", "value": "gemini-4-carbon"}]


async def test_first_session_signs_in_then_runs_the_stashed_request(tmp_path, agy):
    credentials = FakeCredentials()
    harness = _harness(tmp_path, agy, managed=False, credentials=credentials)
    try:
        first, first_events = await _run(harness, "use a tool", "m1", reasoning_effort="low")
        assert first.success
        prompt = _text(first_events)
        assert "https://accounts.google.com/o/oauth2/auth?client_id=fake&state=abc" in prompt
        assert "Paste the code here" in prompt
        assert "Confirm it under Settings > Model Providers" in prompt
        assert first_events[-1]["type"] == "step_finish"
        assert credentials.fetched == []
        # The control plane hears a code is coming before the link is shown.
        types = [event["type"] for event in first_events]
        assert types.index("sign_in_pending") < types.index("token")

        second, events = await _run(harness, "4/0AfakeAuthorizationCode123", "m2")
    finally:
        await harness.close()

    assert second.success, second
    assert all(event.get("messageId", "m2") == "m2" for event in events)
    reply = _text(events)
    assert reply.startswith(
        "Signed in to Antigravity as user@example.com. To use this account in your other "
        "sessions, confirm it under Settings > Model Providers."
    )
    assert reply.endswith("Hello from gemini-4-hydrogen")
    assert [provider for provider, _ in credentials.stored] == ["google"]
    saved = json.loads(credentials.stored[0][1])
    assert saved["token"]["refresh_token"] == "r-4/0AfakeAuthorizationCode123"
    assert len([event for event in events if event["type"] == "step_start"]) == 1
    # Signed in: a later code-shaped message is an ordinary prompt again.
    pending = [event for event in events if event["type"] == "sign_in_pending"]
    assert pending == [{"type": "sign_in_pending", "pending": False}]


async def test_a_stopped_sign_in_is_cleared_on_the_next_turn(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    try:
        await _run(harness, "first request", "m1")
        assert await harness.stop_execution(5)
        _, events = await _run(harness, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "m2")
    finally:
        await harness.close()
    pending = [event for event in events if event["type"] == "sign_in_pending"]
    assert pending[0] == {"type": "sign_in_pending", "pending": False}


async def test_rejected_code_shows_a_new_link_and_keeps_the_request(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    try:
        await _run(harness, "original request", "m1")
        outcome, events = await _run(harness, "bad-code-not-accepted-by-google", "m2")
        assert outcome.success
        assert "Google did not accept that code. Try again with a new link." in _text(events)
        assert "https://accounts.google.com/" in _text(events)
        # A new link means another code to keep out of the transcript.
        assert [event["type"] for event in events].count("sign_in_pending") == 1
        outcome, events = await _run(harness, "4/0AsecondAttemptCode1234", "m3")
    finally:
        await harness.close()
    assert outcome.success
    assert _text(events).endswith("Hello from gemini-4-hydrogen")


async def test_plain_message_while_signing_in_repeats_the_link(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    try:
        await _run(harness, "first request", "m1")
        outcome, events = await _run(harness, "what do I do now?", "m2")
    finally:
        await harness.close()
    assert outcome.success
    assert "https://accounts.google.com/" in _text(events)


async def test_denied_stored_credential_falls_back_to_sign_in(tmp_path, agy):
    harness = _harness(tmp_path, agy, credentials=FakeCredentials(deny=True))
    try:
        outcome, events = await _run(harness, "hello")
    finally:
        await harness.close()
    assert outcome.success
    assert "Open this link" in _text(events)


async def test_model_missing_from_the_plan_fails_with_the_tier(tmp_path, agy):
    harness = _harness(tmp_path, agy)
    try:
        outcome, _ = await _run(harness, "hello", model="google/gemini-4-neon")
    finally:
        await harness.close()
    assert not outcome.success
    assert outcome.error == (
        "gemini-4-neon is not available on your Google AI plan (Fake Tier). "
        "Pick another Gemini model for this session."
    )


async def test_abort_cancels_the_running_turn(tmp_path, agy):
    harness = _harness(tmp_path, agy)
    try:
        turn = asyncio.create_task(_run(harness, "slow work"))
        for _ in range(100):
            if harness._turn_active:
                break
            await asyncio.sleep(0.02)
        assert await harness.abort()
        outcome, events = await turn
    finally:
        await harness.close()
    assert outcome.cancelled and not outcome.success
    assert events[-1]["reason"] == "cancelled"


async def test_resume_adopts_a_known_session_only(tmp_path, agy):
    harness = _harness(tmp_path, agy)
    try:
        assert await harness.resume_session("persisted")
        assert harness.session_id == "persisted"
        assert not await harness.resume_session("unknown")
        assert harness.session_id == "persisted"
    finally:
        await harness.close()


async def test_resume_without_a_sign_in_starts_fresh(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    try:
        assert not await harness.resume_session("persisted")
        await harness.create_session()
        assert harness.session_id is None
    finally:
        await harness.close()


async def test_missing_binary_is_a_start_failure(tmp_path):
    harness = _harness(tmp_path, tmp_path / "missing-agy")
    with pytest.raises(HarnessStartError, match="not installed"):
        await harness.create_session()


def test_environment_drops_other_google_credential_routes():
    env = clean_agy_env(
        {
            "PATH": "/bin",
            "GEMINI_API_KEY": "k",
            "GOOGLE_APPLICATION_CREDENTIALS": "/c",
            "OI_MCP_TOKEN": "t",
        }
    )
    assert env == {"PATH": "/bin"}


def test_session_mcp_servers_translate_to_acp_entries():
    servers = (
        {"name": "local", "type": "local", "command": ["npx", "server"], "env": {"A": "1"}},
        {"name": "remote", "url": "https://mcp.example/sse", "headers": {"X": "y"}},
        {"name": "off", "url": "https://off.example", "enabled": False},
        {
            "name": "personal",
            "type": "remote",
            "url": "https://p.example",
            "headers": {"Authorization": "Bearer proxy"},
            "managed_proxy": {"version": MANAGED_MCP_VERSION, "auth_mode": "user_oauth"},
        },
    )
    translated = mcp_configuration(servers)
    names = [entry["name"] for entry in translated]
    assert names == ["local", "remote"]
    assert translated[0] == {
        "name": "local",
        "command": "npx",
        "args": ["server"],
        "env": [{"name": "A", "value": "1"}],
    }
    assert translated[1] == {
        "type": "http",
        "name": "remote",
        "url": "https://mcp.example/sse",
        "headers": [{"name": "X", "value": "y"}],
    }
    assert "off" not in names


@pytest.mark.parametrize(
    "servers",
    [
        ({"name": "oi", "url": "https://x.example"},),
        ({"name": "a", "url": "https://x.example"}, {"name": "a", "url": "https://y.example"}),
        ({"name": "a", "url": "https://user:pass@x.example"},),
        ({"name": "a", "type": "local", "command": "not-a-list"},),
    ],
)
def test_invalid_mcp_servers_fail_the_start(servers):
    with pytest.raises(HarnessStartError):
        mcp_configuration(servers)


@pytest.mark.parametrize(
    "name,kind,expected",
    [
        ("run_command", "execute", "bash"),
        ("view_file", "read", "read"),
        ("replace_file_content", "edit", "edit"),
        ("grep_search", "search", "grep"),
        ("mcp_oi_create_pull_request", "other", "create_pull_request"),
        ("mcp_github_search", "other", "mcp_github_search"),
        ("some_new_tool", "fetch", "webfetch"),
        ("some_new_tool", "other", "some_new_tool"),
    ],
)
def test_canonical_tool_names(name, kind, expected):
    assert canonical_tool_name(name, kind) == expected


def test_reply_text_is_cumulative_and_bounded(monkeypatch):
    from sandbox_runtime.harness.antigravity import events as module

    monkeypatch.setattr(module, "MAX_TEXT_CHARS", 8)
    state = AcpTurnEvents("m", "gemini-4-hydrogen")
    chunk = {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hello "}}
    state.accept(chunk)
    state.accept(chunk)
    (event, finish) = state.finish({"stopReason": "end_turn"})
    assert event["content"] == "hello he" + module.TEXT_TRUNCATION_NOTICE
    assert finish["reason"] == "end_turn" and "tokens" not in finish


@pytest.mark.parametrize(
    "text,expected",
    [
        ("4/0AfakeAuthorizationCode123", True),
        ("https://antigravity.google/oauth-callback?code=4/0Aabc&state=x", True),
        ("please sign me in", False),
        ("short", False),
    ],
)
def test_code_detection(text, expected):
    assert looks_like_code(text) is expected


class RefusingCredentials(FakeCredentials):
    async def store(self, provider: str, secret: str) -> None:
        raise RuntimeCredentialDenied(
            "You already have a Google AI account connected as user@example.com. "
            "Remove it under Settings > Model Providers, then sign in again."
        )


async def test_refused_save_still_runs_the_request_and_says_why(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False, credentials=RefusingCredentials())
    try:
        await _run(harness, "hello", "m1")
        outcome, events = await _run(harness, "4/0AfakeAuthorizationCode123", "m2")
    finally:
        await harness.close()
    assert outcome.success
    reply = _text(events)
    assert (
        "The sign-in works for this session but was not saved to your account: "
        "You already have a Google AI account connected as user@example.com. "
        "Remove it under Settings > Model Providers, then sign in again." in reply
    )
    assert reply.endswith("Hello from gemini-4-hydrogen")


async def test_unavailable_credential_stays_retryable(tmp_path, agy):
    harness = _harness(tmp_path, agy, credentials=FakeCredentials(unavailable=True))
    try:
        # Not a HarnessStartError: the supervisor restarts the bridge and retries.
        with pytest.raises(CredentialUnavailable) as raised:
            await harness.open()
        assert not isinstance(raised.value, HarnessStartError)
        outcome, _ = await _run(harness, "hello")
    finally:
        await harness.close()
    assert not outcome.success
    assert (
        outcome.error == "Antigravity could not load your Google sign-in right now; retry shortly"
    )


async def test_replaced_connection_resumes_the_session_before_prompting(tmp_path, agy, frames):
    harness = _harness(tmp_path, agy)
    try:
        first, _ = await _run(harness, "hello", "m1")
        assert first.success and harness.session_id == "s1"
        assert await harness.stop_execution(5)
        second, events = await _run(harness, "again", "m2")
    finally:
        await harness.close()
    assert second.success
    assert _text(events) == "Hello from gemini-4-hydrogen"
    sent = [frame for frame in frames() if frame["method"]]
    after_restart = sent[[frame["method"] for frame in sent].index("session/prompt") + 1 :]
    methods = [frame["method"] for frame in after_restart]
    assert methods.index("session/resume") < methods.index("session/prompt")
    assert "session/new" not in methods
    prompt = next(frame for frame in after_restart if frame["method"] == "session/prompt")
    assert prompt["params"]["sessionId"] == "s1"


async def test_replaced_connection_that_cannot_resume_starts_over_and_says_so(tmp_path, agy):
    harness = _harness(tmp_path, agy)
    try:
        await _run(harness, "hello", "m1")
        assert await harness.stop_execution(5)
        (tmp_path / "state" / "fake-sessions.json").unlink()
        outcome, events = await _run(harness, "again", "m2")
    finally:
        await harness.close()
    assert outcome.success
    assert _text(events) == CONTEXT_LOST_NOTICE + "Hello from gemini-4-hydrogen"


async def test_exhausted_turn_budget_is_reported_as_a_timeout(tmp_path, agy):
    harness = _harness(tmp_path, agy)
    try:
        outcome, _ = await _run(harness, "slow work", max_duration_seconds=0.5)
    finally:
        await harness.close()
    assert not outcome.success
    assert outcome.error == "Antigravity did not finish within the turn's 0.5s time limit."


async def test_cancelled_turn_leaves_no_notification_reader_behind(tmp_path, agy):
    harness = _harness(tmp_path, agy)
    try:
        turn = asyncio.create_task(_run(harness, "slow work"))
        for _ in range(100):
            if harness._turn_active:
                break
            await asyncio.sleep(0.02)
        turn.cancel()
        with pytest.raises(asyncio.CancelledError):
            await turn
        leftover = [
            task
            for task in asyncio.all_tasks()
            if "next_notification" in repr(task.get_coro()) and not task.done()
        ]
        assert leftover == []
    finally:
        await harness.close()


async def test_stopping_during_sign_in_reaps_the_login_and_drops_the_request(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    try:
        await _run(harness, "original request", "m1")
        signin = harness._signin
        assert signin is not None and signin.waiting
        process = signin._process
        assert await harness.stop_execution(5)
        assert process.returncode is not None
        assert harness._signin is None and harness._stashed is None
        # The cancelled request never runs: the next message starts a new sign-in.
        outcome, events = await _run(harness, "4/0AfakeAuthorizationCode123", "m2")
    finally:
        await harness.close()
    assert outcome.success
    assert "Open this link" in _text(events)


async def test_a_sign_in_that_will_not_stop_is_retried_and_accepts_no_code(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    try:
        await _run(harness, "original request", "m1")
        signin = harness._signin
        assert signin is not None
        real_stop = signin.stop
        attempts = []

        async def stubborn_stop(timeout_seconds):
            attempts.append(timeout_seconds)
            return False if len(attempts) == 1 else await real_stop(timeout_seconds=timeout_seconds)

        signin.stop = stubborn_stop
        assert not await harness.stop_execution(1)
        # No longer the active sign-in, so a pasted code cannot reach it,
        # but it is kept so the next stop retries it.
        assert harness._signin is None and harness._unstopped_signins == [signin]
        assert await harness.stop_execution(5)
        assert harness._unstopped_signins == [] and len(attempts) == 2
        assert not signin.waiting
    finally:
        await harness.close()


async def test_a_cancelled_sign_in_stop_keeps_the_handle_for_retry(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    try:
        await _run(harness, "original request", "m1")
        signin = harness._signin
        assert signin is not None
        process = signin._process
        real_stop = signin.stop
        entered = asyncio.Event()

        async def hanging_stop(timeout_seconds):
            entered.set()
            await asyncio.sleep(3600)

        signin.stop = hanging_stop
        task = asyncio.create_task(harness.stop_execution(5))
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # The cancelled stop kept ownership of the login process.
        assert harness._unstopped_signins == [signin] and signin._process is process
        signin.stop = real_stop
        assert await harness.stop_execution(5)
        assert harness._unstopped_signins == [] and process.returncode is not None
    finally:
        await harness.close()


async def test_cancelling_the_real_sign_in_stop_mid_wait_keeps_the_process(
    tmp_path, agy, monkeypatch
):
    from sandbox_runtime.harness.antigravity import signin as signin_module

    harness = _harness(tmp_path, agy, managed=False)
    try:
        await _run(harness, "original request", "m1")
        signin = harness._signin
        assert signin is not None
        process = signin._process
        real_wait = signin_module.wait_for_process_exit
        waiting = asyncio.Event()

        async def blocked_wait(proc):
            waiting.set()
            await asyncio.sleep(3600)

        # The real AgySignIn.stop() runs; only its wait for the exit blocks.
        monkeypatch.setattr(signin_module, "wait_for_process_exit", blocked_wait)
        task = asyncio.create_task(harness.stop_execution(30))
        await waiting.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert signin._process is process
        assert harness._unstopped_signins == [signin]

        monkeypatch.setattr(signin_module, "wait_for_process_exit", real_wait)
        assert await harness.stop_execution(5)
        assert process.returncode is not None
        assert signin._process is None and harness._unstopped_signins == []
    finally:
        await harness.close()


async def test_cancelling_a_sign_in_turn_clears_the_pending_sign_in(tmp_path, agy):
    harness = _harness(tmp_path, agy, managed=False)
    reached = asyncio.Event()

    async def emit(event):
        if event["type"] == "token" and "Open this link" in event["content"]:
            reached.set()
            await asyncio.sleep(60)

    try:
        turn = asyncio.create_task(harness.run_prompt(HarnessPrompt("m1", "request"), emit))
        await asyncio.wait_for(reached.wait(), 10)
        process = harness._signin._process
        turn.cancel()
        with pytest.raises(asyncio.CancelledError):
            await turn
        assert process.returncode is not None
        assert harness._signin is None and harness._stashed is None
    finally:
        await harness.close()


def test_sparse_tool_updates_keep_status_and_output():
    events = AcpTurnEvents("m1", "gemini-4-hydrogen")
    call = {"toolCallId": "c1", "name": "run_command", "kind": "execute", "rawInput": {}}
    text = [{"type": "content", "content": {"type": "text", "text": "hi"}}]
    events.accept({"sessionUpdate": "tool_call", "status": "in_progress", **call, "content": text})
    [done] = events.accept(
        {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed"}
    )
    assert done["status"] == "completed" and done["output"] == "hi"
    [later] = events.accept(
        {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "content": text}
    )
    assert later["status"] == "completed"
    replaced = [{"type": "content", "content": {"type": "text", "text": "bye"}}]
    [changed] = events.accept(
        {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "content": replaced}
    )
    assert changed["output"] == "bye"
