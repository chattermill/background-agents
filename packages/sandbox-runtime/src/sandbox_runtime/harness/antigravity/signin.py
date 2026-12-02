"""In-session sign-in to a personal Google AI subscription, performed by agy itself.

agy's own terminal sign-in (``agy acp --login``) prints a Google consent URL
and waits for the code the Antigravity callback page shows. The runtime relays
the URL to the user as the agent's reply and feeds the next message back as
the code. agy does the whole OAuth exchange and saves the credential; the
runtime never sees the authorization code's exchange or calls Google itself.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import re
import signal
from typing import TYPE_CHECKING

from ...process_output import wait_for_process_exit

if TYPE_CHECKING:
    from collections.abc import Mapping
    from pathlib import Path

URL_TIMEOUT_SECONDS = 30.0
EXCHANGE_TIMEOUT_SECONDS = 60.0
STOP_TIMEOUT_SECONDS = 5.0
_URL = re.compile(rb"https://accounts\.google\.com/\S+")
_SIGNED_IN = re.compile(rb"Logged in as (\S+?)\.?\s*$", re.MULTILINE)
# What the Antigravity callback page shows: an authorization code ("4/0A..."),
# or the page's own URL. Either is one token with no whitespace.
_CODE = re.compile(r"^\S{20,4096}$")


class SignInError(RuntimeError):
    """The sign-in could not start or the code was not accepted. The message is user-facing."""


def looks_like_code(text: str) -> bool:
    return bool(_CODE.match(text.strip()))


class AgySignIn:
    """One pending ``agy acp --login`` process."""

    def __init__(self, command: tuple[str, ...], env: Mapping[str, str], cwd: Path) -> None:
        self._command = command
        self._env = dict(env)
        self._cwd = cwd
        self._process: asyncio.subprocess.Process | None = None
        self._output = bytearray()
        self._reader: asyncio.Task[None] | None = None

    @property
    def waiting(self) -> bool:
        return self._process is not None and self._process.returncode is None

    async def start(self) -> str:
        """Start the sign-in and return the consent URL to show the user."""
        self._process = await asyncio.create_subprocess_exec(
            *self._command,
            cwd=self._cwd,
            env=self._env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
        )
        self._reader = asyncio.create_task(self._read(), name="agy-signin-output")
        try:
            async with asyncio.timeout(URL_TIMEOUT_SECONDS):
                while not (match := _URL.search(self._output)):
                    if self._process.returncode is not None:
                        raise SignInError("Antigravity sign-in exited before showing a link")
                    await asyncio.sleep(0.05)
        except TimeoutError:
            await self.stop()
            raise SignInError("Antigravity sign-in did not show a link in time") from None
        except BaseException:
            await self.stop()
            raise
        return match.group(0).decode()

    async def complete(self, code: str) -> str | None:
        """Hand agy the pasted code; returns the signed-in email when agy reports one."""
        process = self._process
        if process is None or process.stdin is None or process.returncode is not None:
            raise SignInError("The sign-in link expired")
        mark = len(self._output)
        try:
            process.stdin.write(code.strip().encode() + b"\n")
            await process.stdin.drain()
            async with asyncio.timeout(EXCHANGE_TIMEOUT_SECONDS):
                await wait_for_process_exit(process)
            if self._reader is not None:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(self._reader, 1.0)
        except (TimeoutError, ConnectionError, BrokenPipeError):
            await self.stop()
            raise SignInError("Antigravity did not finish the sign-in") from None
        signed_in = _SIGNED_IN.search(bytes(self._output[mark:]))
        if process.returncode != 0 or not signed_in:
            raise SignInError("Google did not accept that code")
        return signed_in.group(1).decode(errors="replace")

    async def stop(self, timeout_seconds: float = STOP_TIMEOUT_SECONDS) -> bool:
        """End the sign-in; True when the login process is confirmed gone within the budget.

        The process handle is dropped only once the process has exited, so a
        failed or cancelled stop can be retried.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + max(0.0, timeout_seconds)
        process = self._process
        if process is not None and process.returncode is None:
            for sig, share in ((signal.SIGTERM, 0.5), (signal.SIGKILL, 1.0)):
                # A group whose leader exited but is not yet reaped raises
                # PermissionError on macOS; the wait below reaps it either way.
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(process.pid, sig)
                budget = max(0.0, (deadline - loop.time()) * share)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(wait_for_process_exit(process), budget)
                if process.returncode is not None:
                    break
            if process.returncode is None:
                return False
        self._process = None
        if self._reader is not None:
            self._reader.cancel()
            await asyncio.gather(self._reader, return_exceptions=True)
            self._reader = None
        return True

    async def _read(self) -> None:
        assert self._process is not None and self._process.stdout is not None
        while chunk := await self._process.stdout.read(4096):
            # Bounded: the sign-in prints a few lines; never retain more.
            if len(self._output) < 64 * 1024:
                self._output.extend(chunk)
