"""Zalo send adapter for Meta alerts. Not the Zalo Ads package.

Webhook URL and secret come from the tenant configuration passed in.
oa_zns is a frame only.
"""
from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any, Callable

Transport = Callable[[str, bytes, dict[str, str]], None]


class ZaloNotifier:
    def __init__(
        self,
        *,
        mode: str,
        webhook_url: str = "",
        webhook_secret: str = "",
        transport: Transport | None = None,
    ) -> None:
        self.mode = (mode or "").strip().lower()
        self.webhook_url = webhook_url.strip()
        self.webhook_secret = webhook_secret
        self.transport = transport

    def send(self, text: str) -> None:
        if self.mode == "oa_zns":
            raise NotImplementedError("oa_zns")
        if self.mode != "webhook":
            raise ValueError("zalo_mode_unknown")
        if not self.webhook_url:
            raise ValueError("zalo_webhook_unconfigured")
        body = json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")
        signature = hmac.new(
            self.webhook_secret.encode("utf-8"),
            body,
            hashlib.sha256,
        ).hexdigest()
        headers = {
            "Content-Type": "application/json",
            "X-PTT-Signature": signature,
        }
        if self.transport is None:
            self._post(body, headers)
            return
        self.transport(self.webhook_url, body, headers)

    def _post(self, body: bytes, headers: dict[str, str]) -> None:
        import urllib.request

        request = urllib.request.Request(
            self.webhook_url,
            data=body,
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            response.read()


def notifier_from_tenant(config: dict[str, Any], transport: Transport | None = None) -> ZaloNotifier:
    return ZaloNotifier(
        mode=str(config.get("zalo_mode") or "webhook"),
        webhook_url=str(config.get("zalo_webhook_url") or ""),
        webhook_secret=str(config.get("zalo_webhook_secret") or ""),
        transport=transport,
    )
