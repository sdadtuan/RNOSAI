"""Errors for asset generation. Messages never include secrets or prompts."""

from __future__ import annotations


class AssetError(Exception):
    def __init__(self, code: str, detail: str | None = None) -> None:
        super().__init__(code if detail is None else f"{code}: {detail}")
        self.code = code
        self.detail = detail


class BeforeSendError(AssetError):
    """The adapter failed before the vendor accepted the job. A declared fallback may run."""


class PollPending(AssetError):
    """The vendor job is still running. The worker must poll the same vendor id later."""

    def __init__(self) -> None:
        super().__init__("poll_pending")


class PollTransient(AssetError):
    """A temporary poll failure. The worker keeps the same vendor id and tries again."""

    def __init__(self) -> None:
        super().__init__("poll_transient")


class AssetDisabled(AssetError):
    def __init__(self) -> None:
        super().__init__("asset_generation_disabled")
