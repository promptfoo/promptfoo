"""Verify tokenizer cache selection and isolation of the smoke CLI's subprocesses."""

import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import smoke_cli

# tiktoken's cache filename for the published cl100k_base vocabulary.
CACHE_KEY = "9b5ad71b2ce5302211f9c61530b329a4922fc6a4"
VOCABULARY = b"fixture vocabulary"


class SmokeEnvironmentTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.host = Path(directory.name)
        digest = patch.object(
            smoke_cli, "TOKENIZER_SHA256", hashlib.sha256(VOCABULARY).hexdigest()
        )
        digest.start()
        self.addCleanup(digest.stop)

    def test_verified_vocabulary_is_copied_from_the_preferred_cache(self):
        explicit = {"TIKTOKEN_CACHE_DIR": str(self.host / "explicit")}
        legacy = {"DATA_GYM_CACHE_DIR": str(self.host / "legacy")}
        for variables, folder in [
            ({**explicit, **legacy}, "explicit"),
            (legacy, "legacy"),
            ({}, "data-gym-cache"),
        ]:
            with (
                self.subTest(folder=folder),
                tempfile.TemporaryDirectory() as directory,
            ):
                source = self.host / folder / CACHE_KEY
                source.parent.mkdir()
                source.write_bytes(VOCABULARY)
                before = source.stat().st_mtime_ns
                work = Path(directory)
                env = {}
                with (
                    patch.dict(os.environ, variables, clear=True),
                    patch.object(tempfile, "gettempdir", return_value=str(self.host)),
                    patch.object(smoke_cli, "run_process") as download,
                ):
                    smoke_cli.prepare_tokenizer(work, env)
                download.assert_not_called()
                cached = Path(env["TIKTOKEN_CACHE_DIR"]) / CACHE_KEY
                self.assertTrue(cached.is_relative_to(work))
                self.assertEqual(cached.read_bytes(), VOCABULARY)
                self.assertEqual(source.read_bytes(), VOCABULARY)
                self.assertEqual(source.stat().st_mtime_ns, before)
                source.unlink()

    def test_disabled_cache_propagates_download_timeout_despite_a_valid_legacy_cache(
        self,
    ):
        (self.host / CACHE_KEY).write_bytes(VOCABULARY)
        settings = {"TIKTOKEN_CACHE_DIR": "", "DATA_GYM_CACHE_DIR": str(self.host)}
        timeout = subprocess.TimeoutExpired("python", 60)
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.dict(os.environ, settings, clear=True),
            patch.object(smoke_cli, "run_process", side_effect=timeout) as download,
            self.assertRaises(subprocess.TimeoutExpired),
        ):
            smoke_cli.prepare_tokenizer(Path(directory), {})
        download.assert_called_once()

    def test_corrupt_cache_is_preserved_and_children_get_isolated_settings(self):
        source = self.host / CACHE_KEY
        source.write_bytes(b"corrupt")
        before = source.stat().st_mtime_ns
        private = {
            "LANGCHAIN_TRACING": "true",
            "LANGSMITH_API_KEY": "synthetic-tracing-key",
            "ANTHROPIC_API_KEY": "synthetic-provider-key",
            "DOTENV_OVERRIDE": "true",
            "DOTENV_CONFIG_PATH": str(self.host / "host.env"),
        }
        network = {
            "HTTPS_PROXY": "http://proxy.invalid:3128",
            "REQUESTS_CA_BUNDLE": "/synthetic/ca.pem",
        }
        host = {
            **private,
            **network,
            "HOME": str(self.host),
            "TIKTOKEN_CACHE_DIR": str(self.host),
            "OPENAI_API_KEY": "synthetic-host-key",
            "PROMPTFOO_PASS_RATE_THRESHOLD": "0",
        }
        children = []

        def inspect(command, *, cwd, env, timeout):
            children.append((cwd, env.copy()))
            for key in private:
                self.assertNotIn(key, env)
            for key in (
                "HOME",
                "USERPROFILE",
                "XDG_STATE_HOME",
                "TMPDIR",
                "TIKTOKEN_CACHE_DIR",
            ):
                path = Path(env[key])
                self.assertTrue(path.is_relative_to(cwd), key)
                self.assertTrue(path.is_dir(), key)
            env_file = Path(env["DOTENV_PATH"])
            self.assertTrue(env_file.is_relative_to(cwd))
            self.assertEqual(env_file.read_bytes(), b"")
            if len(children) == 1:
                self.assertIn("-I", command)
                self.assertIn("cl100k_base", command[-1])
                self.assertEqual(timeout, 60)
            else:
                raise subprocess.CalledProcessError(1, command)

        with (
            patch.dict(os.environ, host, clear=True),
            patch.object(smoke_cli, "run_process", side_effect=inspect),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            smoke_cli.main()
        (work, download), (ingest_dir, ingest) = children
        self.assertEqual(ingest_dir, work)
        self.assertFalse(work.exists())
        self.assertEqual(source.read_bytes(), b"corrupt")
        self.assertEqual(source.stat().st_mtime_ns, before)
        self.assertNotIn("OPENAI_API_KEY", download)
        for key, value in network.items():
            self.assertEqual(download[key], value)
        self.assertEqual(ingest["HTTPS_PROXY"], "")
        self.assertNotIn("REQUESTS_CA_BUNDLE", ingest)
        self.assertEqual(ingest["OPENAI_API_KEY"], "local-smoke-key")
        self.assertEqual(ingest["LANGSMITH_TRACING"], "false")
        self.assertEqual(ingest["LANGCHAIN_TRACING_V2"], "false")
        self.assertEqual(ingest["PROMPTFOO_PASS_RATE_THRESHOLD"], "100")


if __name__ == "__main__":
    unittest.main()
