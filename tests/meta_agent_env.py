"""Put a test database URL in the environment and put the old value back."""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from pytest import MonkeyPatch


@contextmanager
def restored_env(**values: str) -> Iterator[MonkeyPatch]:
    monkeypatch = MonkeyPatch()
    try:
        for name, value in values.items():
            monkeypatch.setenv(name, value)
        yield monkeypatch
    finally:
        monkeypatch.undo()
