"""GĐ3 D9 part B: key ring / versioned blobs, re-encrypt job, decrypt log, production rule, read / write tokens.

FAKE keys and FAKE tokens only (tests/fixtures/gd3_d9_token_vectors.json, shared with the Jest spec of
services/ptt-crm-api/src/agency/token-vault.util.ts). No network, no Meta call.
"""
from __future__ import annotations

import base64
import contextlib
import json
import logging
import os
import unittest
from pathlib import Path
from typing import Any, Iterator
from unittest.mock import patch

try:
    import cryptography  # noqa: F401

    HAVE_CRYPTO = True
except ImportError:  # pragma: no cover - the venv of the API has it (requirements.txt)
    HAVE_CRYPTO = False

from ptt_meta.audit_stub import ListAuditSink, event_payload, get_audit_sink, set_audit_sink

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = json.loads((ROOT / "tests/fixtures/gd3_d9_token_vectors.json").read_text(encoding="utf-8"))
RING_ENV: dict[str, str] = FIXTURE["env"]
VECTORS = {v["name"]: v for v in FIXTURE["vectors"]}
FLAG = "PTT_META_AGENT_TOKEN_ROTATION_ENABLED"
STRICT = "PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED"
TENANT_A = "00000000-0000-4000-8000-00000000d9a1"
TENANT_B = "00000000-0000-4000-8000-00000000d9b2"
CLIENT = "00000000-0000-4000-8000-00000000c901"
RAW = "FAKE-raw-jsonb-token-d9"
GLOBAL = "FAKE-global-env-token-d9"
REF = "FAKE-credential-ref-token-d9"
CLEARED = (FLAG, STRICT, "PTT_TOKEN_VAULT_KEY", "PTT_TOKEN_VAULT_KEYS", "PTT_TOKEN_VAULT_ACTIVE_KEY_ID",
           "PTT_META_ACCESS_TOKEN", "META_ACCESS_TOKEN", "PTT_ENV", "SENTRY_ENVIRONMENT", "NODE_ENV",
           "PTT_META_CAMPAIGN_WRITE_PILOT", "PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS", "D9_FAKE_REF",
           "PTT_ZALO_ACCESS_TOKEN", "PTT_GOOGLE_ADS_REFRESH_TOKEN")
SECRETS = [v["token"] for v in FIXTURE["vectors"] if v["token"]] + ["FAKE-k9-token-0004", RAW, GLOBAL, REF] + [
    part.split(":", 1)[1] for part in RING_ENV["PTT_TOKEN_VAULT_KEYS"].split(",")] + [RING_ENV["PTT_TOKEN_VAULT_KEY"]]


def blob(name: str) -> bytes:
    return base64.b64decode(VECTORS[name]["blob"])


@contextlib.contextmanager
def env(**values: str) -> Iterator[None]:
    with patch.dict(os.environ, {}, clear=False):
        for name in CLEARED:
            os.environ.pop(name, None)
        os.environ.update(values)
        yield


def ring_env(**extra: str) -> dict[str, str]:
    return {**RING_ENV, "NODE_ENV": "test", **extra}


def legacy_only(**extra: str) -> dict[str, str]:
    return {"PTT_TOKEN_VAULT_KEY": RING_ENV["PTT_TOKEN_VAULT_KEY"], **extra}


def account(**fields: Any) -> dict[str, Any]:
    return {"tenant_id": TENANT_A, "client_id": CLIENT, "external_account_id": "act_900", **fields}


class SecretFree(unittest.TestCase):
    def setUp(self) -> None:
        self._sink = get_audit_sink()
        self.sink = ListAuditSink()
        set_audit_sink(self.sink)

    def tearDown(self) -> None:
        set_audit_sink(self._sink)

    def assert_no_secret(self, *chunks: Any) -> None:
        text = "\n".join(str(c) for c in chunks) + "\n" + json.dumps(
            [event_payload(e) for e in self.sink.events], default=str)
        for secret in SECRETS:
            self.assertNotIn(secret, text)

    def actions(self) -> list[str]:
        return [e.action for e in self.sink.events]


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestFlagOffIsD8(SecretFree):
    def test_ring_ignored_and_envelope_not_read(self) -> None:
        from ptt_meta import token_crypto as tc

        with env(**{k: v for k, v in RING_ENV.items() if k != FLAG}):
            self.assertIsNone(tc.load_key_ring())
            self.assertEqual(tc.decrypt_token(blob("legacy")), "FAKE-legacy-token-0001")
            self.assertIsNone(tc.decrypt_token(blob("k1")))
            self.assertIsNone(tc.decrypt_token(blob("k2")))
            written = tc.encrypt_token("FAKE-written-d8")
            self.assertEqual(tc.blob_key_id(written), tc.LEGACY_KEY_ID)
            self.assertEqual(tc.encrypt_token_versioned("FAKE-written-d8")[:4] != tc.ENVELOPE_MAGIC, True)

    def test_flag_on_without_keys_is_d8(self) -> None:
        from ptt_meta import token_crypto as tc

        with env(**legacy_only(**{FLAG: "1"})):
            self.assertIsNone(tc.load_key_ring())
            self.assertEqual(tc.decrypt_token(blob("legacy")), "FAKE-legacy-token-0001")
            self.assertIsNone(tc.decrypt_token(blob("k2")))

    def test_resolution_order_and_no_audit(self) -> None:
        from ptt_meta.token_vault import _resolve_d8, resolve_meta_access_token

        cases = [
            account(access_token_encrypted=blob("legacy"), meta={"access_token": RAW}),
            account(access_token_encrypted=b"\x00" * 40, credential_ref="D9_FAKE_REF"),
            account(access_token_encrypted=b"\x00" * 40),
            account(meta={"access_token": RAW}),
            account(meta=json.dumps({"access_token": RAW})),
            account(),
        ]
        with env(**legacy_only(D9_FAKE_REF=REF, PTT_META_ACCESS_TOKEN=GLOBAL, NODE_ENV="production")):
            got = [resolve_meta_access_token(dict(a), purpose="x", actor="y") for a in cases]
            self.assertEqual(got, [_resolve_d8(dict(a)) for a in cases])
            self.assertEqual(got, ["FAKE-legacy-token-0001", REF, GLOBAL, GLOBAL, GLOBAL, GLOBAL])
        with env(**legacy_only(NODE_ENV="production")):
            self.assertEqual(resolve_meta_access_token(account(meta={"access_token": RAW})), RAW)
        self.assertEqual(self.sink.events, [])

    def test_gateway_decrypt_event_unchanged(self) -> None:
        from ptt_meta.gateway import read_graph, reset_gateway_state, set_transport

        reset_gateway_state()
        set_transport(lambda url: (200, {"id": "act_900"}))
        try:
            with env(**legacy_only()):
                read_graph(account={"external_account_id": "act_900", "access_tier": "limited", "access_token_encrypted": blob("legacy")},
                           ad_account_id="act_900", path="act_900", purpose="read_account")
        finally:
            set_transport(None)
            reset_gateway_state()
        events = [e for e in self.sink.events if e.action == "gateway.decrypt"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].after, {"purpose": "read_account", "result": "present"})
        self.assertEqual(events[0].actor, "meta_gateway")
        self.assert_no_secret()


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestKeyIds(SecretFree):
    def ring(self):
        from ptt_meta.token_crypto import load_key_ring

        return load_key_ring(ring_env())

    def test_vectors_by_key_id(self) -> None:
        from ptt_meta import token_crypto as tc

        ring = self.ring()
        for v in FIXTURE["vectors"]:
            raw = base64.b64decode(v["blob"])
            self.assertEqual(tc.blob_key_id(raw), v["key_id"])
            dec = tc.decrypt_token_versioned(raw, ring)
            self.assertEqual(dec.token, v["token"])
        self.assertEqual(tc.decrypt_token_versioned(blob("unknown_key"), ring).result, tc.RESULT_UNKNOWN_KEY)
        self.assertEqual(tc.decrypt_token_versioned(blob("k1"), ring).key_id, "k1")
        self.assertEqual(tc.decrypt_token_versioned(None, ring).result, tc.RESULT_MISSING)

    def test_decrypt_token_with_ring_reads_both_keys(self) -> None:
        from ptt_meta import token_crypto as tc

        with env(**ring_env()):
            self.assertEqual(tc.decrypt_token(blob("k1")), "FAKE-k1-token-0002")
            self.assertEqual(tc.decrypt_token(blob("k2")), "FAKE-k2-token-0003")
            self.assertEqual(tc.decrypt_token(blob("legacy")), "FAKE-legacy-token-0001")
            with self.assertLogs("ptt_meta.token_crypto", level="WARNING") as logs:
                self.assertIsNone(tc.decrypt_token(blob("unknown_key")))
        self.assertIn("unknown_key_id", "\n".join(logs.output))
        self.assert_no_secret(*logs.output)

    def test_encrypt_versioned_uses_active_key(self) -> None:
        from ptt_meta import token_crypto as tc

        ring = self.ring()
        written = tc.encrypt_token_versioned("FAKE-new-d9", ring)
        self.assertEqual(tc.blob_key_id(written), "k2")
        self.assertEqual(tc.decrypt_token_versioned(written, ring).token, "FAKE-new-d9")
        back = tc.encrypt_token_versioned("FAKE-new-d9", tc.KeyRing(ring.keys, tc.LEGACY_KEY_ID))
        self.assertEqual(tc.blob_key_id(back), tc.LEGACY_KEY_ID)
        with env(**legacy_only()):
            self.assertEqual(tc.decrypt_token(back), "FAKE-new-d9")
        with env(**ring_env()):
            self.assertEqual(tc.blob_key_id(tc.encrypt_token("FAKE-new-d9")), tc.LEGACY_KEY_ID)

    def test_key_id_is_authenticated(self) -> None:
        from ptt_meta import token_crypto as tc

        ring = self.ring()
        forged = bytearray(blob("k1"))
        forged[6] = ord("2")
        self.assertEqual(tc.blob_key_id(bytes(forged)), "k2")
        self.assertIsNone(tc.decrypt_token_versioned(bytes(forged), ring).token)

    def test_legacy_blob_that_looks_like_an_envelope(self) -> None:
        from ptt_meta import token_crypto as tc

        nonce = tc.ENVELOPE_MAGIC + b"\x02k1" + b"\x00" * 5
        with env(**legacy_only()), patch("ptt_meta.token_crypto.os.urandom", return_value=nonce):
            written = tc.encrypt_token("FAKE-lookalike-token-with-some-length")
        self.assertEqual(tc.blob_key_id(written), "k1")
        dec = tc.decrypt_token_versioned(written, self.ring())
        self.assertEqual((dec.token, dec.key_id), ("FAKE-lookalike-token-with-some-length", tc.LEGACY_KEY_ID))

    def test_broken_ring_fails_closed(self) -> None:
        from ptt_meta import token_crypto as tc

        for bad in ({"PTT_TOKEN_VAULT_ACTIVE_KEY_ID": "k7"}, {"PTT_TOKEN_VAULT_KEYS": "k1"},
                    {"PTT_TOKEN_VAULT_KEYS": "legacy:abc"}, {"PTT_TOKEN_VAULT_KEYS": "bad id:abc"}):
            with self.subTest(bad=list(bad)):
                with self.assertRaises(tc.TokenVaultError) as caught:
                    tc.load_key_ring(ring_env(**bad))
                self.assertIn(str(caught.exception), {"key_ring_invalid", "active_key_id_invalid"})
                with env(**ring_env(**bad)), self.assertLogs("ptt_meta.token_crypto", level="WARNING") as logs:
                    self.assertIsNone(tc.decrypt_token(blob("legacy")))
                self.assert_no_secret(caught.exception, *logs.output)

    def test_reprs_hold_no_secret(self) -> None:
        from ptt_meta import token_crypto as tc

        ring = self.ring()
        dec = tc.decrypt_token_versioned(blob("k2"), ring)
        self.assert_no_secret(repr(ring), str(ring), repr(dec), str(dec))


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestOtherChannels(SecretFree):
    def test_channels_still_decrypt_with_flag_on(self) -> None:
        from ptt_email.esp_credentials import _resolve_api_key
        from ptt_google.token_vault import resolve_google_refresh_token
        from ptt_meta.token_crypto import encrypt_token
        from ptt_zalo.token_vault import resolve_zalo_access_token, resolve_zalo_refresh_token

        with env(**legacy_only()):
            old = {name: encrypt_token(f"FAKE-{name}-d8-blob") for name in ("zalo", "google", "email", "agency")}
        with env(**ring_env()):
            self.assertEqual(resolve_zalo_access_token({"access_token_encrypted": old["zalo"]}), "FAKE-zalo-d8-blob")
            self.assertEqual(resolve_zalo_refresh_token(
                {"meta": {"refresh_token_encrypted": base64.b64encode(old["zalo"]).decode()}}), "FAKE-zalo-d8-blob")
            self.assertEqual(resolve_google_refresh_token({"access_token_encrypted": old["google"]}),
                             "FAKE-google-d8-blob")
            self.assertEqual(_resolve_api_key({"access_token_encrypted": old["email"]}, "sendgrid"),
                             "FAKE-email-d8-blob")
            from ptt_meta.token_crypto import decrypt_token

            self.assertEqual(decrypt_token(old["agency"]), "FAKE-agency-d8-blob")
            self.assertEqual(decrypt_token(encrypt_token("FAKE-agency-new")), "FAKE-agency-new")


class FlakyStore:
    """Wraps an in-memory store; the first swap of `row_id` sees the token refreshed just before."""

    def __init__(self, inner: Any, tenant: str, row_id: str, fresh: bytes) -> None:
        self.inner, self.tenant, self.row_id, self.fresh = inner, tenant, row_id, fresh

    def rows(self, *args: Any) -> Any:
        return self.inner.rows(*args)

    def swap(self, tenant_id: str, row_id: str, old: bytes, new: bytes) -> bool:
        if row_id == self.row_id and self.fresh is not None:
            self.inner.data[(self.tenant, row_id)]["access_token_encrypted"] = self.fresh
            self.fresh = None
        return self.inner.swap(tenant_id, row_id, old, new)


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestReencrypt(SecretFree):
    def store(self):
        from ptt_meta.token_reencrypt import InMemoryTokenRowStore

        return InMemoryTokenRowStore({
            (TENANT_A, "a1"): {"channel": "meta", "access_token_encrypted": blob("legacy")},
            (TENANT_A, "a2"): {"channel": "meta", "access_token_encrypted": blob("k1")},
            (TENANT_A, "a3"): {"channel": "meta", "access_token_encrypted": blob("k2")},
            (TENANT_A, "a4"): {"channel": "meta", "access_token_encrypted": b"\x07" * 48},
            (TENANT_A, "a5"): {"channel": "zalo", "access_token_encrypted": blob("legacy")},
            (TENANT_B, "b1"): {"channel": "meta", "access_token_encrypted": blob("legacy")},
        })

    def test_dry_run_writes_nothing(self) -> None:
        from ptt_meta.token_reencrypt import reencrypt_tokens

        store = self.store()
        before = {k: dict(v) for k, v in store.data.items()}
        stats = reencrypt_tokens(store, TENANT_A, environ=ring_env(), audit_sink=self.sink)
        self.assertTrue(stats.dry_run)
        self.assertEqual(store.data, before)
        self.assertEqual(dict(stats.before), {"legacy": 2, "k1": 1, "k2": 1})
        self.assertEqual((stats.reencrypted, stats.already_active, dict(stats.failed)), (2, 1, {"undecryptable": 1}))

    def test_real_run_moves_everything_and_is_idempotent(self) -> None:
        from ptt_meta.token_crypto import blob_key_id, decrypt_token_versioned, load_key_ring
        from ptt_meta.token_reencrypt import reencrypt_tokens

        store = self.store()
        ring = load_key_ring(ring_env())
        stats = reencrypt_tokens(store, TENANT_A, dry_run=False, batch_size=2, environ=ring_env(),
                                 audit_sink=self.sink)
        self.assertEqual((stats.reencrypted, stats.already_active, stats.conflicts), (2, 1, 0))
        self.assertEqual(dict(stats.after), {"k2": 3, "legacy": 1})
        self.assertEqual(stats.remaining_on_old_keys, 1)
        expect = {"a1": "FAKE-legacy-token-0001", "a2": "FAKE-k1-token-0002", "a3": "FAKE-k2-token-0003"}
        for rid, token in expect.items():
            raw = store.data[(TENANT_A, rid)]["access_token_encrypted"]
            self.assertEqual(blob_key_id(raw), "k2")
            self.assertEqual(decrypt_token_versioned(raw, ring).token, token)
        self.assertEqual(store.data[(TENANT_A, "a4")]["access_token_encrypted"], b"\x07" * 48)
        self.assertEqual(store.data[(TENANT_A, "a5")]["access_token_encrypted"], blob("legacy"))
        self.assertEqual(store.data[(TENANT_B, "b1")]["access_token_encrypted"], blob("legacy"))
        snapshot = {k: dict(v) for k, v in store.data.items()}
        again = reencrypt_tokens(store, TENANT_A, dry_run=False, environ=ring_env(), audit_sink=self.sink)
        self.assertEqual((again.reencrypted, again.already_active), (0, 3))
        self.assertEqual(store.data, snapshot)
        events = [e for e in self.sink.events if e.action == "token_vault.reencrypt"]
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0].tenant_id, TENANT_A)
        self.assertEqual(events[0].after["active_key_id"], "k2")
        self.assert_no_secret(stats, again, stats.as_dict())

    def test_channel_scope_and_limit(self) -> None:
        from ptt_meta.token_crypto import blob_key_id
        from ptt_meta.token_reencrypt import reencrypt_tokens

        store = self.store()
        stats = reencrypt_tokens(store, TENANT_A, dry_run=False, channels=("zalo",), environ=ring_env(),
                                 audit_sink=self.sink)
        self.assertEqual(stats.reencrypted, 1)
        self.assertEqual(blob_key_id(store.data[(TENANT_A, "a5")]["access_token_encrypted"]), "k2")
        self.assertEqual(store.data[(TENANT_A, "a1")]["access_token_encrypted"], blob("legacy"))
        limited = reencrypt_tokens(self.store(), TENANT_A, dry_run=False, limit=1, environ=ring_env(),
                                   audit_sink=self.sink)
        self.assertEqual(sum(limited.before.values()), 1)

    def test_concurrent_refresh_is_not_overwritten(self) -> None:
        from ptt_meta.token_crypto import encrypt_token
        from ptt_meta.token_reencrypt import reencrypt_tokens

        with env(**legacy_only()):
            fresh = encrypt_token("FAKE-refreshed-meanwhile")
        store = FlakyStore(self.store(), TENANT_A, "a1", fresh)
        stats = reencrypt_tokens(store, TENANT_A, dry_run=False, environ=ring_env(), audit_sink=self.sink)
        self.assertEqual(stats.conflicts, 1)
        self.assertEqual(store.inner.data[(TENANT_A, "a1")]["access_token_encrypted"], fresh)

    def test_requires_flag_ring_and_tenant(self) -> None:
        from ptt_meta.token_crypto import TokenVaultError
        from ptt_meta.token_reencrypt import reencrypt_tokens

        for environ, code in ((legacy_only(), "token_rotation_disabled"),
                              (legacy_only(**{FLAG: "1"}), "token_rotation_disabled")):
            with self.assertRaises(TokenVaultError) as caught:
                reencrypt_tokens(self.store(), TENANT_A, environ=environ)
            self.assertEqual(str(caught.exception), code)
        with self.assertRaises(TokenVaultError):
            reencrypt_tokens(self.store(), "", environ=ring_env())
        with self.assertRaises(TokenVaultError):
            reencrypt_tokens(self.store(), TENANT_A, channels=(), environ=ring_env())


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestDecryptLog(SecretFree):
    def test_every_resolution_is_logged_without_token(self) -> None:
        from ptt_meta.token_vault import resolve_meta_access_token

        with env(**ring_env()):
            token = resolve_meta_access_token(account(access_token_encrypted=blob("k1")), purpose="insights_sync",
                                              actor="insights_sync")
            missing = resolve_meta_access_token(account(), purpose="token_refresh", actor="token_refresh")
        self.assertEqual((token, missing), ("FAKE-k1-token-0002", None))
        first, second = self.sink.events
        self.assertEqual((first.action, first.actor, first.object_ref, first.tenant_id),
                         ("token_vault.decrypt", "insights_sync", "act_900", TENANT_A))
        self.assertEqual({k: first.after[k] for k in ("purpose", "key_id", "result", "source")},
                         {"purpose": "insights_sync", "key_id": "k1", "result": "present", "source": "encrypted"})
        self.assertEqual(first.after["process"], os.getpid())
        self.assertEqual(second.after["result"], "missing")
        self.assert_no_secret()

    def test_without_tenant_goes_to_the_log_line(self) -> None:
        from ptt_meta.token_vault import resolve_meta_access_token

        with env(**ring_env()), self.assertLogs("ptt_meta.token_vault", level="INFO") as logs:
            resolve_meta_access_token({"external_account_id": "900", "access_token_encrypted": blob("k2")},
                                      purpose="capi_dispatch", actor="capi_dispatch")
        self.assertIn("actor=capi_dispatch ad_account=act_900 purpose=capi_dispatch key_id=k2 result=present",
                      "\n".join(logs.output))
        self.assertIsNone(self.sink.events[0].tenant_id)
        self.assert_no_secret(*logs.output)

    def test_gateway_event_is_extended(self) -> None:
        from ptt_meta.gateway import read_graph, reset_gateway_state, set_transport

        reset_gateway_state()
        set_transport(lambda url: (200, {"id": "act_900"}))
        try:
            with env(**ring_env()):
                read_graph(account={"external_account_id": "act_900", "access_tier": "limited", "access_token_encrypted": blob("k2")},
                           ad_account_id="act_900", path="act_900", purpose="read_account")
        finally:
            set_transport(None)
            reset_gateway_state()
        events = [e for e in self.sink.events if e.action == "gateway.decrypt"]
        self.assertEqual(len(events), 1)
        self.assertEqual(self.actions().count("token_vault.decrypt"), 0)
        self.assertEqual({k: events[0].after[k] for k in ("purpose", "result", "key_id", "source")},
                         {"purpose": "read_account", "result": "present", "key_id": "k2", "source": "encrypted"})
        self.assertEqual(events[0].after["process"], os.getpid())
        self.assert_no_secret()

    def test_gateway_logs_refusals(self) -> None:
        from ptt_meta.gateway import read_graph, reset_gateway_state, set_transport
        from ptt_meta.token_vault import StrictTokenVaultError

        reset_gateway_state()
        set_transport(lambda url: (200, {}))
        try:
            with env(**ring_env(NODE_ENV="production")), self.assertRaises(StrictTokenVaultError) as caught:
                read_graph(account={"external_account_id": "act_900", "access_tier": "limited", "meta": {"access_token": RAW}},
                           ad_account_id="act_900", path="act_900", purpose="read_account")
        finally:
            set_transport(None)
            reset_gateway_state()
        refused = [e for e in self.sink.events if e.action == "gateway.decrypt"]
        self.assertEqual(refused[0].after["result"], "refused")
        self.assertIn("token_vault.production_reject", self.actions())
        self.assert_no_secret(caught.exception, repr(caught.exception))

    def test_decrypt_failure_log_has_no_message(self) -> None:
        from ptt_meta.token_crypto import decrypt_token

        with env(**legacy_only()), self.assertLogs("ptt_meta.token_crypto", level="WARNING") as logs:
            self.assertIsNone(decrypt_token(blob("k1")))
        self.assertEqual(logs.output, ["WARNING:ptt_meta.token_crypto:token vault decrypt failed: InvalidTag"])


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestProductionRule(SecretFree):
    def test_detection(self) -> None:
        from ptt_meta.token_vault import is_production

        self.assertTrue(is_production({}))
        self.assertTrue(is_production({"NODE_ENV": "production"}))
        self.assertTrue(is_production({"NODE_ENV": "prod-ish"}))
        self.assertFalse(is_production({"NODE_ENV": "development"}))
        self.assertFalse(is_production({"PTT_ENV": "staging", "NODE_ENV": "production"}))
        self.assertTrue(is_production({"PTT_ENV": "production", "NODE_ENV": "test"}))

    def test_production_refuses_raw_and_env_fallback(self) -> None:
        from ptt_meta.token_vault import ProductionTokenVaultError, resolve_meta_access_token

        prod = ring_env(NODE_ENV="production", PTT_META_ACCESS_TOKEN=GLOBAL, D9_FAKE_REF=REF)
        with env(**prod):
            with self.assertRaises(ProductionTokenVaultError) as undecryptable:
                resolve_meta_access_token(account(access_token_encrypted=b"\x07" * 48, credential_ref="D9_FAKE_REF"))
            with self.assertRaises(ProductionTokenVaultError):
                resolve_meta_access_token(account(access_token_encrypted=b"\x07" * 48))
            self.assertEqual(resolve_meta_access_token(account(meta={"access_token": RAW})), GLOBAL)
            self.assertEqual(resolve_meta_access_token(account()), GLOBAL)
            self.assertEqual(resolve_meta_access_token(account(access_token_encrypted=blob("k2"))),
                             "FAKE-k2-token-0003")
        with env(**{k: v for k, v in prod.items() if k != "PTT_META_ACCESS_TOKEN"}):
            with self.assertRaises(ProductionTokenVaultError) as raw:
                resolve_meta_access_token(account(meta={"access_token": RAW}), purpose="p")
        self.assertEqual(raw.exception.code, "raw_token_refused_in_production")
        self.assertEqual(undecryptable.exception.code, "encrypted_token_undecryptable")
        self.assertEqual(self.actions().count("token_vault.production_reject"), 3)
        refused = [e for e in self.sink.events if e.action == "token_vault.decrypt" and e.after["result"] == "refused"]
        self.assertEqual(len(refused), 3)
        self.assert_no_secret(raw.exception, undecryptable.exception)

    def test_outside_production_or_flag_off_keeps_fallbacks(self) -> None:
        from ptt_meta.token_vault import resolve_meta_access_token

        with env(**ring_env(NODE_ENV="development")):
            self.assertEqual(resolve_meta_access_token(account(meta={"access_token": RAW})), RAW)
        with env(**ring_env(NODE_ENV="staging", D9_FAKE_REF=REF)):
            self.assertEqual(resolve_meta_access_token(
                account(access_token_encrypted=b"\x07" * 48, credential_ref="D9_FAKE_REF")), REF)
        with env(**legacy_only(NODE_ENV="production")):
            self.assertEqual(resolve_meta_access_token(account(meta={"access_token": RAW})), RAW)

    def test_strict_with_d9_is_never_looser(self) -> None:
        from ptt_meta.token_vault import StrictTokenVaultError, resolve_meta_access_token

        for node_env in ("development", "production"):
            with env(**ring_env(NODE_ENV=node_env, PTT_META_ACCESS_TOKEN=GLOBAL, **{STRICT: "1"})):
                with self.assertRaises(StrictTokenVaultError):
                    resolve_meta_access_token(account(meta={"access_token": RAW}))
                with self.assertRaises(StrictTokenVaultError):
                    resolve_meta_access_token(account(access_token_encrypted=b"\x07" * 48))
                self.assertEqual(resolve_meta_access_token(account(access_token_encrypted=blob("k1"))),
                                 "FAKE-k1-token-0002")
        self.assertEqual(self.actions().count("token_vault.strict_reject"), 4)
        self.assert_no_secret()


@unittest.skipUnless(HAVE_CRYPTO, "cryptography not installed")
class TestReadWriteTokens(SecretFree):
    def test_classify(self) -> None:
        from ptt_meta.token_vault import classify_token_scopes

        self.assertEqual(classify_token_scopes(["ads_read", "ads_management"]), "write_capable")
        self.assertEqual(classify_token_scopes("{ads_read,ads_management}"), "write_capable")
        self.assertEqual(classify_token_scopes(["ads_read"]), "read_only")
        self.assertEqual(classify_token_scopes([]), "unknown")
        self.assertEqual(classify_token_scopes(None), "unknown")
        self.assertEqual(classify_token_scopes(["business_management"]), "unknown")

    def test_write_token_needs_scope_and_pilot(self) -> None:
        from ptt_meta.token_vault import WriteTokenError, resolve_meta_access_token, resolve_meta_write_token

        writer = account(access_token_encrypted=blob("k2"), token_scopes=["ads_read", "ads_management"])
        reader = account(access_token_encrypted=blob("k2"), token_scopes=["ads_read"])
        unknown = account(access_token_encrypted=blob("k2"))
        pilot = ring_env(PTT_META_CAMPAIGN_WRITE_PILOT="1")
        with env(**pilot):
            self.assertEqual(resolve_meta_write_token(writer, actor="w"), "FAKE-k2-token-0003")
            errors = []
            for acc in (reader, unknown):
                with self.assertRaises(WriteTokenError) as caught:
                    resolve_meta_write_token(acc)
                errors.append(caught.exception)
            self.assertEqual([e.code for e in errors], ["token_not_write_capable"] * 2)
            self.assertEqual(resolve_meta_access_token(reader, purpose="read"), "FAKE-k2-token-0003")
        with env(**ring_env(PTT_META_CAMPAIGN_WRITE_PILOT="1", PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS="other")):
            with self.assertRaises(WriteTokenError) as other:
                resolve_meta_write_token(writer)
        with env(**ring_env()):
            with self.assertRaises(WriteTokenError) as off:
                resolve_meta_write_token(writer)
        with env(**legacy_only(PTT_META_CAMPAIGN_WRITE_PILOT="1")):
            with self.assertRaises(WriteTokenError) as disabled:
                resolve_meta_write_token(writer)
        with env(**pilot):
            with self.assertRaises(WriteTokenError) as empty:
                resolve_meta_write_token(account(token_scopes=["ads_management"]))
        self.assertEqual([other.exception.code, off.exception.code, disabled.exception.code, empty.exception.code],
                         ["write_not_enabled_for_account", "write_not_enabled_for_account",
                          "token_rotation_disabled", "token_missing"])
        self.assert_no_secret(*errors, other.exception, off.exception, disabled.exception, empty.exception)


class TestCallSitesPassPurpose(unittest.TestCase):
    def test_call_sites(self) -> None:
        for rel, purpose in (("ptt_meta/campaign_write.py", "campaign_write"),
                             ("ptt_meta/insights_sync.py", "insights_sync"),
                             ("ptt_meta/insights_breakdown.py", "insights_breakdown"),
                             ("ptt_meta/capi_dispatch.py", "capi_dispatch"),
                             ("ptt_meta/token_refresh.py", "token_refresh")):
            text = (ROOT / rel).read_text(encoding="utf-8")
            calls = text.count("resolve_meta_access_token(") - text.count("import resolve_meta_access_token(")
            self.assertGreaterEqual(calls, 1, rel)
            self.assertEqual(text.count(f'purpose="{purpose}"'), text.count("resolve_meta_access_token(account")
                             + text.count("resolve_meta_access_token(row"), rel)


if __name__ == "__main__":
    logging.basicConfig()
    unittest.main()
