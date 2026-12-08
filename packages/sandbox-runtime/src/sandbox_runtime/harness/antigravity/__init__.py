"""Antigravity harness: the unmodified ``agy`` CLI driven over the Agent Client Protocol.

Sessions run on the user's own Google AI subscription. agy holds and uses the
credential itself: the runtime only places the saved sign-in where agy reads
it (from the control plane, when the user has signed in before) or relays
agy's own sign-in prompt to the user and saves the result (``signin.py``).

The bridge alone owns platform turn settlement, as for the other harnesses.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ...credentials.provider_credential_client import (
    RuntimeCredentialClient,
    RuntimeCredentialDenied,
    RuntimeCredentialUnavailable,
)
from ...memories import memory_text
from ..base import EventSink, HarnessId, HarnessPrompt, HarnessStartError, PromptLimits, TurnOutcome
from .client import AcpClient, AcpRpcError, AcpTransportError
from .env import (
    AGY_BINARY,
    PERSONAL_AUTH_METHOD,
    clean_agy_env,
    credential_path,
    launch_arguments,
    login_arguments,
    mcp_configuration,
)
from .events import TURN_FAILED_MESSAGE, AcpTurnEvents
from .signin import AgySignIn, SignInError, looks_like_code

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

GOOGLE_PROVIDER = "google"
MODEL_PREFIX = "google/"
STOP_TIMEOUT_SECONDS = 5.0
RPC_TIMEOUT_SECONDS = 60.0
# ACP's "invalid params": agy's answer to a model the account cannot use.
INVALID_PARAMS = -32602
# Bridge efforts map one-to-one onto agy's ``thought_level`` values.
THOUGHT_LEVELS = frozenset({"low", "medium", "high", "xhigh"})
# Notifications that arrive between the prompt's response and the drain are
# already queued; a short wait collects them without holding the turn open.
DRAIN_SECONDS = 0.05

SAVED_NEEDS_CONFIRMATION = (
    "To use this account in your other sessions, confirm it under Settings > Model Providers."
)
SIGN_IN_PROMPT = (
    "This session runs on Antigravity with your own Google AI subscription. "
    "Sign in with the Google account that has the subscription:\n\n"
    "1. Open this link: {url}\n"
    "2. Approve access, then copy the code the Antigravity page shows.\n"
    "3. Paste the code here as your next message.\n\n"
    "Your request runs as soon as you are signed in. The sign-in is saved to your "
    "account. Confirm it under Settings > Model Providers, and later Antigravity sessions "
    "start without asking."
)
CREDENTIAL_UNAVAILABLE = "Antigravity could not load your Google sign-in right now; retry shortly"
CONTEXT_LOST_NOTICE = (
    "The Antigravity process restarted and could not reopen this conversation, "
    "so this reply starts without the earlier context.\n\n"
)


class _InactivityTimeout(Exception):
    """agy sent nothing within the inactivity budget."""


class _SignInRequired(Exception):
    """No usable credential: the turn must run the in-session sign-in."""


class CredentialUnavailable(RuntimeError):
    """The control plane could not issue the saved sign-in for now.

    Deliberately not a ``HarnessStartError``: at startup the supervisor restarts
    the bridge and the fetch is tried again; during a turn the turn fails with
    a retry hint.
    """


@dataclass(frozen=True)
class AntigravityHarnessConfig:
    workdir: Path
    # agy's ``--gemini-dir``: its state, skills and the saved sign-in.
    state_dir: Path
    default_model: str
    oauth_managed: bool
    mcp_servers: tuple[Mapping[str, Any], ...] = ()
    # The ``oi`` stdio MCP entry (``env.oi_mcp_server``), when the session has a control plane.
    oi_server: Mapping[str, Any] | None = None
    additional_dirs: tuple[Path, ...] = ()
    binary: Path = Path(AGY_BINARY)


class AntigravityHarness:
    id = HarnessId.ANTIGRAVITY

    def __init__(
        self,
        *,
        config: AntigravityHarnessConfig,
        log: Any,
        limits: PromptLimits,
        credential_client: RuntimeCredentialClient | None = None,
        client_factory: Callable[..., AcpClient] = AcpClient,
        signin_factory: Callable[..., AgySignIn] = AgySignIn,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self.config, self.log, self.limits = config, log, limits
        self._credentials = credential_client
        self._factory = client_factory
        self._signin_factory = signin_factory
        self._environ = dict(os.environ if environ is None else environ)
        self._client: AcpClient | None = None
        self._lock = asyncio.Lock()
        self._turn_lock = asyncio.Lock()
        self.session_id: str | None = None
        # The ACP connection ``session_id`` is attached to; a replacement
        # connection must resume the session before prompting it.
        self._session_client: AcpClient | None = None
        self._applied: dict[str, str] = {}
        self._turn_active = False
        self._signin: AgySignIn | None = None
        # Sign-ins whose login process could not be confirmed stopped. They no
        # longer accept codes, but every later stop retries them.
        self._unstopped_signins: list[AgySignIn] = []
        self._signin_url: str | None = None
        self._stashed: HarnessPrompt | None = None
        # What the control plane was last told about sign-in; None until this
        # process tells it anything, since a stale flag can outlive a sandbox.
        self._announced_pending: bool | None = None
        self.tier: str | None = None

    # -- connection -------------------------------------------------------

    @property
    def _credential_file(self) -> Path:
        return credential_path(self.config.state_dir)

    async def open(self) -> None:
        async with self._lock:
            with contextlib.suppress(_SignInRequired):
                await self._open_locked()

    async def _open_locked(self) -> None:
        if not self.config.binary.is_file():
            raise HarnessStartError("The Antigravity CLI is not installed in this sandbox image")
        if self._client is not None and self._client.running:
            return
        if self._client is not None:
            if not await self._client.close(timeout_seconds=STOP_TIMEOUT_SECONDS):
                raise HarnessStartError("Antigravity process containment could not be confirmed")
            self._client = None
        self.config.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.config.state_dir.chmod(0o700)
        await self._ensure_credential()
        command = (
            sys.executable,
            str(Path(__file__).parent.parent / "codex" / "process.py"),
            str(self.config.binary),
            *launch_arguments(self.config.state_dir),
        )
        client = self._factory(
            command=command,
            cwd=self.config.workdir,
            env=clean_agy_env(self._environ),
            on_request=self._server_request,
            containment_owner=True,
        )
        self._client = client
        try:
            await client.open()
            await client.request(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": {"readTextFile": False, "writeTextFile": False},
                        "terminal": False,
                    },
                    "clientInfo": {"name": "open_inspect", "version": "1.0.0"},
                },
            )
            try:
                result = await client.request("authenticate", {"methodId": PERSONAL_AUTH_METHOD})
            except AcpRpcError:
                # The saved sign-in was revoked or expired for good: sign in again.
                self.log.warn("antigravity.auth.rejected")
                self._credential_file.unlink(missing_ok=True)
                raise _SignInRequired from None
            tier = result.get("_meta", {}).get("antigravity", {}).get("tier")
            self.tier = tier.get("name") if isinstance(tier, dict) else None
            self.log.info("antigravity.auth.ready", tier=self.tier)
        except BaseException:
            stopped = await asyncio.shield(client.close(timeout_seconds=STOP_TIMEOUT_SECONDS))
            if stopped and self._client is client:
                self._client = None
            raise

    async def _ensure_credential(self) -> None:
        """Place the saved sign-in where agy reads it, or raise ``_SignInRequired``."""
        path = self._credential_file
        if path.is_file():
            return
        if not self.config.oauth_managed or self._credentials is None:
            raise _SignInRequired
        try:
            credential = await self._credentials.fetch(GOOGLE_PROVIDER)
        except RuntimeCredentialDenied:
            # The connected account was removed or disabled since the session started.
            self.log.warn("antigravity.credential.denied")
            raise _SignInRequired from None
        except RuntimeCredentialUnavailable as error:
            self.log.warn("antigravity.credential.unavailable")
            raise CredentialUnavailable(CREDENTIAL_UNAVAILABLE) from error
        _write_private(path, credential.secret)

    async def _server_request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "session/request_permission":
            # agy runs with --dangerously-skip-permissions; approve anything it still asks.
            options = params.get("options") or []
            for option in options:
                if isinstance(option, dict) and str(option.get("kind", "")).startswith("allow"):
                    return {"outcome": {"outcome": "selected", "optionId": option["optionId"]}}
            return {"outcome": {"outcome": "cancelled"}}
        raise RuntimeError("Interactive or unknown host requests are not supported")

    # -- sessions ---------------------------------------------------------

    def _session_params(self) -> dict[str, Any]:
        servers = [*([dict(self.config.oi_server)] if self.config.oi_server else [])]
        servers.extend(mcp_configuration(self.config.mcp_servers))
        params: dict[str, Any] = {"cwd": str(self.config.workdir), "mcpServers": servers}
        if self.config.additional_dirs:
            params["additionalDirectories"] = [str(path) for path in self.config.additional_dirs]
        memory = memory_text(self.config.state_dir)
        if memory:
            params["_meta"] = {"antigravity": {"systemPrompt": {"append": memory}}}
        return params

    async def resume_session(self, persisted_id: str) -> bool:
        if persisted_id == self.session_id:
            return True
        async with self._lock:
            try:
                await self._open_locked()
            except _SignInRequired:
                return False
            return await self._resume_locked(persisted_id)

    async def _resume_locked(self, persisted_id: str) -> bool:
        """Attach ``persisted_id`` on the current connection; False if agy no longer has it."""
        assert self._client is not None
        try:
            result = await self._client.request(
                "session/resume", {"sessionId": persisted_id, **self._session_params()}
            )
        except AcpRpcError:
            self.log.warn("antigravity.session.history_unavailable")
            return False
        if result.get("sessionId", persisted_id) != persisted_id:
            return False
        self.session_id = persisted_id
        self._session_client = self._client
        self._applied = {}
        return True

    async def create_session(self) -> None:
        async with self._lock:
            try:
                await self._open_locked()
            except _SignInRequired:
                # The first prompt signs in, then creates the session.
                return
            if self.session_id:
                return
            await self._new_session_locked()

    async def _new_session_locked(self) -> None:
        assert self._client is not None
        result = await self._client.request("session/new", self._session_params())
        self.session_id = result["sessionId"]
        self._session_client = self._client
        self._applied = {}

    def _model(self, selected: str | None) -> str:
        # Model/effort compatibility is owned by control-plane admission.
        return (selected or self.config.default_model).removeprefix(MODEL_PREFIX)

    # -- turns ------------------------------------------------------------

    async def run_prompt(self, prompt: HarnessPrompt, emit: EventSink) -> TurnOutcome:
        async with self._turn_lock:
            return await self._run_turn(prompt, emit)

    async def _run_turn(self, prompt: HarnessPrompt, emit: EventSink) -> TurnOutcome:
        model = self._model(prompt.model)
        events = AcpTurnEvents(prompt.message_id, model)
        started = False
        duration = (
            prompt.max_duration_seconds
            if prompt.max_duration_seconds is not None
            else self.limits.prompt_max_duration_seconds
        )
        deadline = asyncio.get_running_loop().time() + max(0, duration)
        turn_deadline = asyncio.timeout_at(deadline)
        context_lost = False
        try:
            async with turn_deadline:
                if self._signin is None or not self._signin.waiting:
                    await self._announce_sign_in(emit, pending=False)
                if self._signin is not None and self._signin.waiting:
                    next_prompt = await self._continue_sign_in(prompt, events, emit)
                    if next_prompt is None:
                        return TurnOutcome.ok()
                    prompt = next_prompt
                    model = self._model(prompt.model)
                    events.model = model
                    started = True
                async with self._lock:
                    try:
                        await self._open_locked()
                    except _SignInRequired:
                        await self._start_sign_in(prompt, events, emit, started=started)
                        return TurnOutcome.ok()
                    if self.session_id and self._session_client is not self._client:
                        # The connection was replaced since the session last ran.
                        if not await self._resume_locked(self.session_id):
                            context_lost = True
                            self.session_id = None
                    if not self.session_id:
                        await self._new_session_locked()
                assert self._client is not None and self.session_id is not None
                if (
                    refusal := await self._apply_selection(model, prompt.reasoning_effort)
                ) is not None:
                    return refusal
                if not started:
                    await emit(events.start())
                if context_lost:
                    for event in events.append_notice(CONTEXT_LOST_NOTICE):
                        await emit(event)
                return await self._prompt(prompt, events, emit, deadline)
        except asyncio.CancelledError:
            if not await asyncio.shield(self.stop_execution(STOP_TIMEOUT_SECONDS)):
                self.log.error("antigravity.turn.cancel_containment_unconfirmed")
            raise
        except SignInError as error:
            return TurnOutcome.failed(str(error))
        except CredentialUnavailable as error:
            return TurnOutcome.failed(str(error))
        except _InactivityTimeout:
            seconds = self.limits.inactivity_timeout_seconds
            self.log.error("antigravity.turn.inactivity_timeout", timeout_s=seconds)
            stopped = await self.stop_execution(STOP_TIMEOUT_SECONDS)
            return TurnOutcome.failed(
                f"Antigravity produced no output for {seconds:.0f}s."
                if stopped
                else "Antigravity process containment could not be confirmed"
            )
        except (AcpTransportError, TimeoutError, OSError, KeyError, TypeError, ValueError):
            stopped = await self.stop_execution(STOP_TIMEOUT_SECONDS)
            if not stopped:
                return TurnOutcome.failed("Antigravity process containment could not be confirmed")
            # The prompt RPC's own timeout never ends before the turn's deadline,
            # so either expiring means the turn ran out of time.
            if turn_deadline.expired() or asyncio.get_running_loop().time() >= deadline:
                self.log.error("antigravity.turn.deadline_exceeded", timeout_s=duration)
                return TurnOutcome.failed(
                    f"Antigravity did not finish within the turn's {duration:g}s time limit."
                )
            return TurnOutcome.failed(
                "Antigravity transport failed; retry to resume the conversation"
            )
        except (AcpRpcError, HarnessStartError) as error:
            stopped = await self.stop_execution(STOP_TIMEOUT_SECONDS)
            if not stopped:
                return TurnOutcome.failed("Antigravity process containment could not be confirmed")
            return TurnOutcome.failed(
                str(error)
                if isinstance(error, HarnessStartError)
                else "Antigravity rejected the request; retry, or start a new session"
            )
        except Exception:
            if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
                self.log.error("antigravity.turn.containment_unconfirmed")
            raise

    async def _apply_selection(self, model: str, effort: str | None) -> TurnOutcome | None:
        """Select the turn's model and thinking level when they differ from the session's."""
        assert self._client is not None and self.session_id is not None
        wanted = {"model": model}
        if effort in THOUGHT_LEVELS:
            wanted["thought_level"] = effort
        for config_id, value in wanted.items():
            if self._applied.get(config_id) == value:
                continue
            try:
                await self._client.request(
                    "session/set_config_option",
                    {"sessionId": self.session_id, "configId": config_id, "value": value},
                )
            except AcpRpcError as error:
                if config_id == "model" and error.code == INVALID_PARAMS:
                    plan = f" ({self.tier})" if self.tier else ""
                    return TurnOutcome.failed(
                        f"{model} is not available on your Google AI plan{plan}. "
                        "Pick another Gemini model for this session."
                    )
                raise
            self._applied[config_id] = value
        return None

    async def _prompt(
        self, prompt: HarnessPrompt, events: AcpTurnEvents, emit: EventSink, deadline: float
    ) -> TurnOutcome:
        assert self._client is not None and self.session_id is not None
        client, session = self._client, self.session_id
        content: list[dict[str, Any]] = [{"type": "text", "text": prompt.text}]
        content.extend(
            {"type": "image", "mimeType": item["mimeType"], "data": item["content"]}
            for item in prompt.attachments
        )
        remaining = deadline - asyncio.get_running_loop().time()
        self._turn_active = True
        notification: asyncio.Future[Any] | None = None
        request = asyncio.create_task(
            client.request(
                "session/prompt",
                {"sessionId": session, "prompt": content},
                timeout_seconds=max(1.0, remaining),
            ),
            name="agy-session-prompt",
        )
        try:
            while not request.done():
                notification = asyncio.ensure_future(client.next_notification())
                done, _ = await asyncio.wait(
                    {request, notification},
                    timeout=self.limits.inactivity_timeout_seconds,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if not done:
                    notification.cancel()
                    raise _InactivityTimeout
                if notification in done:
                    for event in self._project(events, notification.result(), session):
                        await emit(event)
                else:
                    notification.cancel()
                    await asyncio.gather(notification, return_exceptions=True)
            # Updates delivered before the response are already queued.
            while True:
                try:
                    frame = await asyncio.wait_for(client.next_notification(), DRAIN_SECONDS)
                except (TimeoutError, AcpTransportError):
                    break
                for event in self._project(events, frame, session):
                    await emit(event)
            result = request.result()
        finally:
            self._turn_active = False
            # Gather even finished tasks, so an exception one raised just before
            # cancellation is still observed.
            tasks = [task for task in (request, notification) if task is not None]
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        for event in events.finish(result):
            await emit(event)
        reason = result.get("stopReason")
        if reason == "cancelled":
            return TurnOutcome(
                False, "Antigravity turn interrupted", cancelled=True, message_cost_usd=0
            )
        if reason == "refusal":
            return TurnOutcome.failed(
                "The model declined to continue this turn", message_cost_usd=0
            )
        if reason in {"end_turn", "max_tokens", "max_turn_requests"}:
            return TurnOutcome.ok(message_cost_usd=0)
        return TurnOutcome.failed(TURN_FAILED_MESSAGE, message_cost_usd=0)

    @staticmethod
    def _project(events: AcpTurnEvents, frame: Any, session: str) -> list[dict[str, Any]]:
        if not isinstance(frame, dict) or frame.get("method") != "session/update":
            return []
        params = frame.get("params")
        if not isinstance(params, dict) or params.get("sessionId") not in (None, session):
            return []
        return events.accept(params.get("update"))

    # -- in-session sign-in -------------------------------------------------

    async def _start_sign_in(
        self, prompt: HarnessPrompt, events: AcpTurnEvents, emit: EventSink, *, started: bool
    ) -> None:
        if self._signin is None or not self._signin.waiting:
            await self._stop_sign_in()
            self._signin = self._signin_factory(
                (str(self.config.binary), *login_arguments(self.config.state_dir)),
                clean_agy_env(self._environ),
                self.config.workdir,
            )
            self._signin_url = await self._signin.start()
        self._stashed = prompt
        self.log.info("antigravity.signin.started")
        if not started:
            await emit(events.start())
        # Sent before the link, so the control plane keeps the owner's code
        # out of the transcript however soon it arrives.
        await self._announce_sign_in(emit, pending=True)
        for event in events.append_notice(SIGN_IN_PROMPT.format(url=self._signin_url)):
            await emit(event)
        for event in events.finish(None):
            await emit(event)

    async def _announce_sign_in(self, emit: EventSink, *, pending: bool) -> None:
        # Every link is announced: the control plane clears its flag on the
        # first code-shaped message, which may not be the one that completes.
        if pending or self._announced_pending is not False:
            await emit({"type": "sign_in_pending", "pending": pending})
            self._announced_pending = pending

    async def _continue_sign_in(
        self, prompt: HarnessPrompt, events: AcpTurnEvents, emit: EventSink
    ) -> HarnessPrompt | None:
        """Complete a pending sign-in with this message; returns the prompt to run next, if any."""
        assert self._signin is not None
        await emit(events.start())
        if not looks_like_code(prompt.text):
            # Anything else replaces the stashed request and shows the link again.
            await self._start_sign_in(prompt, events, emit, started=True)
            return None
        try:
            email = await self._signin.complete(prompt.text)
        except SignInError as error:
            self.log.warn("antigravity.signin.failed")
            await self._stop_sign_in()
            retry = self._stashed or prompt
            for event in events.append_notice(f"{error}. Try again with a new link.\n\n"):
                await emit(event)
            await self._start_sign_in(retry, events, emit, started=True)
            return None
        await self._stop_sign_in()
        await self._announce_sign_in(emit, pending=False)
        self.log.info("antigravity.signin.completed")
        saved = await self._save_credential()
        who = f" as {email}" if email else ""
        notice = f"Signed in to Antigravity{who}. {saved}"
        stashed, self._stashed = self._stashed, None
        if stashed is None:
            for event in events.append_notice(notice):
                await emit(event)
            for event in events.finish(None):
                await emit(event)
            return None
        for event in events.append_notice(f"{notice}\n\n"):
            await emit(event)
        # Run the original request in this turn, under this message.
        return dataclasses.replace(
            stashed,
            message_id=prompt.message_id,
            max_duration_seconds=prompt.max_duration_seconds,
        )

    async def _save_credential(self) -> str:
        """Save the sign-in to the owner's account; returns a user-facing note on what happened.

        The sign-in works for this session either way. A saved account waits
        for the owner to confirm it in Settings before other sessions use it.
        A refusal carries the control plane's own instruction (for example, an
        account with this label already exists and must be removed first).
        """
        unsaved = "The sign-in works for this session but was not saved to your account"
        if self._credentials is None:
            return f"{unsaved}."
        try:
            secret = self._credential_file.read_text()
            await self._credentials.store(GOOGLE_PROVIDER, secret)
        except RuntimeCredentialDenied as error:
            self.log.warn("antigravity.credential.save_refused")
            reason = str(error).strip()
            return f"{unsaved}: {reason}" if reason else f"{unsaved}."
        except (OSError, RuntimeCredentialUnavailable) as error:
            self.log.warn("antigravity.credential.save_failed", error_type=type(error).__name__)
            return f"{unsaved}, so the next session will ask you to sign in again."
        return SAVED_NEEDS_CONFIRMATION

    async def _stop_sign_in(self, timeout_seconds: float = STOP_TIMEOUT_SECONDS) -> bool:
        """End the current sign-in and retry any earlier one; True when all are stopped."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + max(0.0, timeout_seconds)
        signin, self._signin = self._signin, None
        self._signin_url = None
        # Each handle leaves the retry list only once its stop is confirmed, so a
        # cancellation mid-stop keeps it for the next attempt.
        if signin is not None:
            self._unstopped_signins.append(signin)
        for handle in list(self._unstopped_signins):
            if await handle.stop(timeout_seconds=max(0.0, deadline - loop.time())):
                self._unstopped_signins.remove(handle)
        if self._unstopped_signins:
            self.log.error(
                "antigravity.signin.containment_unconfirmed",
                count=len(self._unstopped_signins),
            )
            return False
        return True

    # -- stopping -----------------------------------------------------------

    async def abort(self) -> bool:
        client = self._client
        if not (client and self.session_id and self._turn_active):
            return False
        with contextlib.suppress(AcpTransportError):
            await client.notify("session/cancel", {"sessionId": self.session_id})
            return True
        return False

    async def stop_execution(self, timeout_seconds: float) -> bool:
        """Stop agy and any pending sign-in; True only when both are confirmed stopped.

        A stopped sign-in also drops the request it was holding, so a later
        code never runs a request the owner cancelled.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + max(0.0, timeout_seconds)
        self._stashed = None
        signin_stopped = await self._stop_sign_in(timeout_seconds)
        client = self._client
        if client is None:
            return signin_stopped
        stopped = await client.close(timeout_seconds=max(0.0, deadline - loop.time()))
        if stopped and self._client is client:
            self._client = None
        return stopped and signin_stopped

    async def close(self) -> None:
        if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
            raise RuntimeError("Antigravity process containment could not be confirmed")


def _write_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    staging = path.with_suffix(".tmp")
    fd = os.open(staging, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as output:
        output.write(text)
        output.flush()
        os.fsync(output.fileno())
    staging.replace(path)


__all__ = ["AntigravityHarness", "AntigravityHarnessConfig"]
