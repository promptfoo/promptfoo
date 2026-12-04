"""Focused tests for provider helper behavior."""

import importlib.util
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

EXAMPLE_DIR = Path(__file__).resolve().parent
if str(EXAMPLE_DIR) not in sys.path:
    sys.path.insert(0, str(EXAMPLE_DIR))

import provider


class ProviderLoadingTests(unittest.TestCase):
    def test_loads_by_file_path_without_a_sys_modules_entry(self):
        # Promptfoo executes provider modules directly from their file paths.
        spec = importlib.util.spec_from_file_location(
            "promptfoo_adk_provider_by_path", EXAMPLE_DIR / "provider.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertEqual(module._build_steps("hello", {}), ["hello"])
        self.assertIsNone(module._tracer_provider_state.provider)


class BuildStepsTests(unittest.TestCase):
    def test_uses_prompt_when_no_steps_json(self):
        self.assertEqual(provider._build_steps("hello", {}), ["hello"])

    def test_parses_a_json_array_of_strings(self):
        self.assertEqual(
            provider._build_steps("ignored", {"steps_json": '["a", "b"]'}),
            ["a", "b"],
        )

    def test_rejects_non_array_json(self):
        with self.assertRaisesRegex(ValueError, "JSON array of strings"):
            provider._build_steps("unused", {"steps_json": '{"bad": true}'})

    def test_rejects_malformed_json_with_clear_error(self):
        with self.assertRaisesRegex(ValueError, "JSON array of strings"):
            provider._build_steps("unused", {"steps_json": "not json"})


class SessionIdTests(unittest.TestCase):
    def test_explicit_session_id_wins(self):
        session_id = provider._session_id({}, {"session_id": "fixed"})
        self.assertEqual(session_id, "fixed")

    def test_uses_repeat_index_when_present(self):
        session_id = provider._session_id(
            {"evaluationId": "eval-1", "testCaseId": "case-1", "repeatIndex": 2},
            {},
        )
        self.assertEqual(session_id, "promptfoo-adk-eval-1-case-1-repeat-2")

    def test_falls_back_to_defaults(self):
        session_id = provider._session_id({}, {})
        self.assertEqual(session_id, "promptfoo-adk-local-eval-default-test")


class TracerProviderTests(unittest.TestCase):
    def setUp(self):
        # Module-level state is process-wide; reset it so tests can re-install.
        provider._tracer_provider_state = provider._TracerProviderState()
        patcher = patch.object(provider.trace, "set_tracer_provider")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_bounds_traceparent_before_extraction(self) -> None:
        parent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
        for value, expected in (
            (parent, {"traceparent": parent}),
            ("x" * 512, {"traceparent": "x" * 512}),
            ("x" * 513, {}),
            (42, {}),
        ):
            with (
                self.subTest(value=value),
                patch.object(
                    provider, "extract", return_value=provider.otel_context.Context()
                ) as extract,
            ):
                with provider._provider_span(
                    {"traceparent": value}, "http://localhost:4318"
                ):
                    extract.assert_called_once_with(expected)

    def test_same_endpoint_returns_cached_provider(self):
        first = provider._ensure_tracer_provider("http://localhost:4318")
        second = provider._ensure_tracer_provider("http://localhost:4318")
        self.assertIs(first, second)
        self.assertEqual(len(first._active_span_processor._span_processors), 1)

    def test_different_endpoint_keeps_existing_provider(self):
        first = provider._ensure_tracer_provider("http://localhost:4318")
        with self.assertLogs(provider._logger, level="WARNING") as captured:
            second = provider._ensure_tracer_provider("http://localhost:4319")
        self.assertIs(first, second)
        # No additional processor stacked on the original provider.
        self.assertEqual(len(first._active_span_processor._span_processors), 1)
        self.assertTrue(any("ignoring request to switch" in m for m in captured.output))


if __name__ == "__main__":
    unittest.main()
