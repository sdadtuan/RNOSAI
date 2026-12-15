"""DATABASE_URL set for a Postgres test must not leak."""
from __future__ import annotations

import os
import unittest

from tests.meta_agent_env import restored_env


class TestRestoredEnv(unittest.TestCase):
    def test_database_url_is_restored(self) -> None:
        previous = os.environ.pop("DATABASE_URL", None)
        try:
            with restored_env(DATABASE_URL="postgresql://example.invalid/db"):
                self.assertEqual(os.environ["DATABASE_URL"], "postgresql://example.invalid/db")
            self.assertNotIn("DATABASE_URL", os.environ)
        finally:
            if previous is not None:
                os.environ["DATABASE_URL"] = previous
