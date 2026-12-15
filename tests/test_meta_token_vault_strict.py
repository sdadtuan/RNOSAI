"""B2: strict token vault refuses raw JSONB tokens and does not log them."""
from __future__ import annotations

import io
import logging
import os
import unittest
from unittest.mock import MagicMock, patch

from ptt_meta.audit_stub import ListAuditSink, NullAuditSink, get_audit_sink, set_audit_sink
from ptt_meta.token_vault import (
    RAW_TOKEN_COUNT_SQL,
    StrictTokenVaultError,
    count_raw_meta_access_tokens,
    format_raw_token_count,
    resolve_meta_access_token,
    strict_token_vault_enabled,
)
from tests.meta_agent_net_guard import block_outbound_network

FLAG = "PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED"
RAW = "fixture" + "-raw-token"
VAULT = "fixture" + "-vault-token"


class TestStrictTokenVault(unittest.TestCase):
    def tearDown(self) -> None:
        set_audit_sink(NullAuditSink())

    def test_flag_off_still_reads_raw_json_token(self) -> None:
        with patch.dict(os.environ, {FLAG: "0"}, clear=False):
            self.assertFalse(strict_token_vault_enabled())
            tok = resolve_meta_access_token({"meta": {"access_token": RAW}, "external_account_id": "act_000001"})
        self.assertEqual(tok, RAW)

    def test_flag_on_rejects_raw_env_and_credential_without_leaking(self) -> None:
        sink = ListAuditSink()
        set_audit_sink(sink)
        buf = io.StringIO()
        handler = logging.StreamHandler(buf)
        vault_log = logging.getLogger("ptt_meta.token_vault")
        crypto_log = logging.getLogger("ptt_meta.token_crypto")
        vault_log.addHandler(handler)
        crypto_log.addHandler(handler)
        vault_log.setLevel(logging.DEBUG)
        crypto_log.setLevel(logging.DEBUG)
        try:
            with block_outbound_network():
                with patch.dict(
                    os.environ,
                    {FLAG: "1", "PTT_META_ACCESS_TOKEN": RAW, "META_FIXTURE_REF": RAW},
                    clear=False,
                ):
                    with self.assertRaises(StrictTokenVaultError) as raised:
                        resolve_meta_access_token(
                            {
                                "credential_ref": "META_FIXTURE_REF",
                                "external_account_id": "act_000001",
                                "meta": {"access_token": RAW},
                            }
                        )
        finally:
            vault_log.removeHandler(handler)
            crypto_log.removeHandler(handler)
        self.assertEqual(raised.exception.code, "encrypted_token_required")
        self.assertNotIn(RAW, str(raised.exception))
        self.assertNotIn(RAW, repr(raised.exception))
        self.assertNotIn(RAW, buf.getvalue())
        self.assertEqual(len(sink.events), 1)
        rendered = str(sink.events[0])
        self.assertNotIn(RAW, rendered)
        self.assertNotIn("act_000001", rendered)
        self.assertEqual(sink.events[0].after, {"error": "encrypted_token_required"})
        self.assertIsInstance(get_audit_sink(), ListAuditSink)

    def test_flag_on_uses_encrypted_token_and_ignores_raw(self) -> None:
        key = "strict-vault-unit-key"
        with patch.dict(os.environ, {FLAG: "1", "PTT_TOKEN_VAULT_KEY": key}, clear=False):
            from ptt_meta.token_crypto import encrypt_token

            blob = encrypt_token(VAULT)
            tok = resolve_meta_access_token(
                {
                    "access_token_encrypted": blob,
                    "meta": {"access_token": RAW},
                    "credential_ref": "META_FIXTURE_REF",
                }
            )
        self.assertEqual(tok, VAULT)

    def test_flag_on_bad_ciphertext_does_not_fall_through(self) -> None:
        buf = io.StringIO()
        handler = logging.StreamHandler(buf)
        crypto_log = logging.getLogger("ptt_meta.token_crypto")
        crypto_log.addHandler(handler)
        crypto_log.setLevel(logging.DEBUG)
        try:
            with patch.dict(os.environ, {FLAG: "1", "PTT_META_ACCESS_TOKEN": RAW}, clear=False):
                with self.assertRaises(StrictTokenVaultError) as raised:
                    resolve_meta_access_token(
                        {
                            "access_token_encrypted": b"not-ciphertext",
                            "meta": {"access_token": RAW},
                        }
                    )
        finally:
            crypto_log.removeHandler(handler)
        self.assertEqual(raised.exception.code, "encrypted_token_undecryptable")
        self.assertNotIn(RAW, str(raised.exception))
        self.assertNotIn(RAW, buf.getvalue())


class TestRawTokenCount(unittest.TestCase):
    def test_sql_counts_only(self) -> None:
        folded = " ".join(RAW_TOKEN_COUNT_SQL.split()).upper()
        self.assertTrue(folded.startswith("SELECT COUNT(*)::INT"))
        self.assertNotIn("SELECT ID", folded)
        self.assertNotIn("CLIENT_ID", folded)
        self.assertNotIn("ACCESS_TOKEN_ENCRYPTED", folded)

    def test_formatter_and_cursor_print_only_the_count(self) -> None:
        cursor = MagicMock()
        cursor.fetchone.return_value = (4,)
        self.assertEqual(count_raw_meta_access_tokens(cursor), 4)
        cursor.execute.assert_called_once_with(RAW_TOKEN_COUNT_SQL)
        line = format_raw_token_count(4)
        self.assertEqual(line, "raw_meta_access_token_rows=4")
        self.assertNotIn("act_", line)
        self.assertNotIn(RAW, line)


if __name__ == "__main__":
    unittest.main()
