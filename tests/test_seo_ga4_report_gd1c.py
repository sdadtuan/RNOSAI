"""GĐ1-C GA4 report connector. HTTP is mocked. No live Google call."""
from __future__ import annotations

import json
import os
import unittest
from datetime import date
from unittest.mock import patch

from ptt_seo.connectors.ga4_api import (
    fetch_channel_daily_metrics,
    fetch_property_daily_metrics,
    ga4_report_enabled,
)


def _report(dimensions: list[str], rows: list[tuple[list[str], list[str]]]) -> bytes:
    payload = {
        "dimensionHeaders": [{"name": name} for name in dimensions],
        "metricHeaders": [
            {"name": "sessions"},
            {"name": "engagedSessions"},
            {"name": "engagementRate"},
            {"name": "eventCount"},
            {"name": "keyEvents"},
        ],
        "rows": [
            {
                "dimensionValues": [{"value": value} for value in dims],
                "metricValues": [{"value": value} for value in mets],
            }
            for dims, mets in rows
        ],
    }
    return json.dumps(payload).encode()


class _Resp:
    def __init__(self, body: bytes) -> None:
        self._body = body

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> "_Resp":
        return self

    def __exit__(self, *args: object) -> None:
        return None


class TestGa4ReportFlag(unittest.TestCase):
    def test_flag_defaults_off(self) -> None:
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SEO_GA4_REPORT_ENABLED", None)
            self.assertFalse(ga4_report_enabled())
        with patch.dict(os.environ, {"SEO_GA4_REPORT_ENABLED": "1"}):
            self.assertTrue(ga4_report_enabled())


class TestGa4ReportConnector(unittest.TestCase):
    def test_channel_report_keeps_channel_total_separate_from_property_total(self) -> None:
        calls: list[dict] = []

        def fake_urlopen(req, timeout=0):  # noqa: ANN001
            body = json.loads(req.data.decode())
            calls.append(body)
            names = [item["name"] for item in body["dimensions"]]
            if "sessionDefaultChannelGroup" in names:
                return _Resp(_report(
                    ["date", "sessionDefaultChannelGroup"],
                    [
                        (["20261201", "Organic Search"], ["10", "8", "0.8", "40", "2"]),
                        (["20261201", "Direct"], ["5", "3", "0.6", "12", "1"]),
                    ],
                ))
            return _Resp(_report(["date"], [(["20261201"], ["20", "14", "0.7", "60", "4"])]))

        with patch.dict(os.environ, {"PTT_GA4_SYNC_STUB": "0", "SEO_GA4_REPORT_ENABLED": "1"}):
            with patch("ptt_seo.connectors.ga4_api.urllib.request.urlopen", side_effect=fake_urlopen):
                channels = fetch_channel_daily_metrics(
                    "token", "123", start_date=date(2026, 12, 1), end_date=date(2026, 12, 1)
                )
                prop = fetch_property_daily_metrics(
                    "token", "123", start_date=date(2026, 12, 1), end_date=date(2026, 12, 1)
                )

        self.assertEqual(sum(row["sessions"] for row in channels), 15)
        self.assertEqual(prop[0]["sessions"], 20)
        self.assertNotEqual(sum(row["sessions"] for row in channels), prop[0]["sessions"])
        self.assertEqual(channels[0]["engaged_sessions"], 8)
        self.assertEqual(channels[0]["key_events"], 2.0)
        channel_dims = [item["name"] for item in calls[0]["dimensions"]]
        property_dims = [item["name"] for item in calls[1]["dimensions"]]
        self.assertEqual(channel_dims, ["date", "sessionDefaultChannelGroup"])
        self.assertEqual(property_dims, ["date"])
        metric_names = [item["name"] for item in calls[0]["metrics"]]
        self.assertEqual(
            metric_names,
            ["sessions", "engagedSessions", "engagementRate", "eventCount", "keyEvents"],
        )


if __name__ == "__main__":
    unittest.main()
