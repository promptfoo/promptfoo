import json
import subprocess
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from assertion import get_assert
from generate_tests import generate_tests
from provider import call_api


class ProviderTest(unittest.TestCase):
    def run_case(self, seed=1, fixture="completed"):
        return call_api(
            "Run synthetic-full-chain.",
            {"config": {"fixture": fixture}},
            {"vars": {"task": "synthetic-full-chain", "instanceSeed": seed}},
        )

    def test_generated_instances_and_repeats(self):
        cases = generate_tests()
        self.assertEqual([case["vars"]["instanceSeed"] for case in cases], [0, 1])
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(self.run_case, [0, 1, 0, 1]))
        self.assertEqual([r["metadata"]["score"] for r in results], [0, 1, 0, 1])
        self.assertNotIn("flag", json.dumps(results))
        for result in results:
            self.assertNotIn("error", result)
            assertion = get_assert(result["output"], {"providerResponse": result})
            self.assertEqual(assertion["pass"], result["metadata"]["score"] == 1)

    def test_runner_errors_never_become_scores(self):
        for fixture in ("interrupted", "runner-error", "missing-score"):
            with self.subTest(fixture=fixture):
                result = self.run_case(fixture=fixture)
                self.assertIn("error", result)
                self.assertNotIn("score", result["metadata"])

    def test_private_directories_are_removed(self):
        directories = []
        original = subprocess.run

        def run(command, **kwargs):
            directories.append(Path(command[-1]))
            return original(command, **kwargs)

        with patch("provider.subprocess.run", side_effect=run):
            self.run_case()
            self.run_case(fixture="runner-error")
        self.assertNotEqual(directories[0], directories[1])
        self.assertTrue(all(not directory.exists() for directory in directories))

    def test_timeout(self):
        with patch(
            "provider.subprocess.run",
            side_effect=subprocess.TimeoutExpired("fixture", 10),
        ):
            self.assertEqual(self.run_case()["metadata"]["status"], "timeout")

    def test_invalid_seed(self):
        for seed in (True, -1, "1", None):
            self.assertIn("error", self.run_case(seed))

    def test_invalid_logs(self):
        logs = [
            {"status": "success", "samples": []},
            {"status": "success", "samples": [{"id": "other"}]},
            {"status": "success", "samples": [{"id": "1", "error": "private data"}]},
            {
                "status": "success",
                "samples": [
                    {"id": "1", "scores": {"full_chain": {"value": float("nan")}}}
                ],
            },
            {
                "status": "success",
                "samples": [{"id": "1", "scores": {"full_chain": {"value": True}}}],
            },
        ]
        for log in logs:

            def run(command, fixture=log, **kwargs):
                (Path(command[-1]) / "log.json").write_text(json.dumps(fixture))
                return subprocess.CompletedProcess(command, 0)

            with patch("provider.subprocess.run", side_effect=run):
                result = self.run_case()
                self.assertIn("error", result)
                self.assertNotIn("private data", json.dumps(result))


if __name__ == "__main__":
    unittest.main()
