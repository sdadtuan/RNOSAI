"""New agent helpers must not open a socket to Meta or Zalo."""
from __future__ import annotations

import socket
import unittest
import urllib.request

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, ListAuditSink, record_audit
from ptt_meta.log_mask import mask_text
from tests.meta_agent_net_guard import OutboundNetworkBlocked, block_outbound_network, is_llm_host

GRAPH = "https://graph.facebook.com/v19.0/me"
ZALO = "https://openapi.zalo.me/v2.0/oa/getoa"


class TestNetGuard(unittest.TestCase):
    def test_blocks_meta_and_zalo_before_connect(self) -> None:
        previous = socket.getdefaulttimeout()
        socket.setdefaulttimeout(0.5)
        try:
            with block_outbound_network():
                for url in (GRAPH, ZALO):
                    with self.assertRaises(OutboundNetworkBlocked):
                        urllib.request.urlopen(url)
                for host in ("graph.facebook.com", "openapi.zalo.me", "1.1.1.1", "api.openai.com"):
                    with self.assertRaises(OutboundNetworkBlocked):
                        socket.getaddrinfo(host, 443)
                self.assertTrue(is_llm_host("api.openai.com"))
                self.assertTrue(is_llm_host("api.anthropic.com"))
                with self.assertRaises(OutboundNetworkBlocked):
                    urllib.request.urlopen("https://api.anthropic.com/v1/messages")
        finally:
            socket.setdefaulttimeout(previous)

    def test_allows_loopback_and_restores(self) -> None:
        urlopen = urllib.request.urlopen
        getaddrinfo = socket.getaddrinfo
        with block_outbound_network():
            self.assertIsNot(urllib.request.urlopen, urlopen)
            try:
                socket.create_connection(("127.0.0.1", 1), timeout=0.2)
            except OutboundNetworkBlocked:
                self.fail("loopback was blocked")
            except OSError:
                pass
            infos = socket.getaddrinfo("localhost", 1)
            self.assertTrue(infos)
        self.assertIs(urllib.request.urlopen, urlopen)
        self.assertIs(socket.getaddrinfo, getaddrinfo)

    def test_agent_helpers_make_no_outbound_call(self) -> None:
        with block_outbound_network():
            self.assertFalse(flag_enabled("PTT_META_AGENT_GATEWAY_ENABLED", {}))
            self.assertEqual(mask_text("Khach Test A act_000001"), "Khach Test A act_000001")
            sink = ListAuditSink()
            record_audit(
                AuditEvent(action="noop", actor="tester", object_ref="act_000001"),
                sink=sink,
            )
            self.assertEqual(len(sink.events), 1)


if __name__ == "__main__":
    unittest.main()
