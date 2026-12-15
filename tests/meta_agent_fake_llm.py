"""Recorded LLM client for tests. It never opens a socket."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class FakeLlmResponse:
    text: str
    parsed: dict | None = None


class FakeLlmClient:
    """Returns one recorded response. `complete` does not call a provider."""

    def __init__(self, response: FakeLlmResponse) -> None:
        self._response = response
        self.prompts: list[str] = []

    def complete(self, prompt: str) -> FakeLlmResponse:
        self.prompts.append(prompt)
        return self._response
