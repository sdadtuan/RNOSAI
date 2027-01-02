import os
import unittest
from unittest.mock import patch

from ptt_seo import report_flags
from ptt_seo.connectors import ga4_sync
from ptt_seo.connectors.ga4_api import ga4_report_enabled

FLAG = "SEO_GA4_REPORT_ENABLED"
TENANT = "11111111-1111-4111-8111-111111111111"


class TestSeoReportFlagRuntime(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.addCleanup(report_flags.install_seo_flag_reader, None)

    def resolve(self, env, stored, tenant=TENANT):
        def reader(tenant_id, name):
            self.calls.append((tenant_id, name))
            if isinstance(stored, Exception):
                raise stored
            return stored

        report_flags.install_seo_flag_reader(reader)
        with patch.dict(os.environ, {FLAG: env, "PTT_META_AGENT_DEFAULT_TENANT_ID": tenant}):
            result = report_flags.effective_seo_flag(FLAG)
            self.assertEqual(ga4_report_enabled(), result.enabled)
            return result.enabled, result.source

    def test_env_lock_wins(self):
        for raw in ("0", "false", "no", "off", "locked"):
            self.assertEqual(self.resolve(raw, True), (False, "env_locked_off"))
        self.assertEqual(self.calls, [])

    def test_db_wins_over_env_on(self):
        self.assertEqual(self.resolve("1", False), (False, "db"))
        self.assertEqual(self.resolve("", True), (True, "db"))
        self.assertEqual(self.calls, [(TENANT, FLAG)] * 2)

    def test_without_row(self):
        self.assertEqual(self.resolve("true", None), (True, "env_override"))
        self.assertEqual(self.resolve("", None), (False, "default_off"))
        self.assertEqual(self.resolve("yes", None), (False, "default_off"))

    def test_read_error_is_off(self):
        self.assertEqual(self.resolve("1", RuntimeError("down")), (False, "default_off"))

    def test_without_tenant_keeps_env(self):
        self.assertEqual(self.resolve("", True, tenant=""), (False, "default_off"))
        self.assertEqual(self.resolve("1", False, tenant=""), (True, "env_override"))
        self.assertEqual(self.calls, [])

    def test_sync_uses_runtime_flag(self):
        self.assertIs(ga4_sync.ga4_report_enabled, ga4_report_enabled)
