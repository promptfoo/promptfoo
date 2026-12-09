"""Google ADK provider inputs and trace export."""

import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter


class ProviderTests(unittest.TestCase):
    def setUp(self):
        # The Python worker loads a fresh module without registering it in sys.modules.
        spec = importlib.util.spec_from_file_location(
            "adk_by_path", Path(__file__).with_name("provider.py")
        )
        self.provider = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.provider)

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
                patch.object(self.provider, "_ensure_tracer_provider"),
                patch.object(
                    self.provider,
                    "extract",
                    return_value=self.provider.otel_context.Context(),
                ) as extract,
            ):
                with self.provider._provider_span(
                    {"traceparent": value}, "http://localhost:4318"
                ):
                    extract.assert_called_once_with(expected)

    def test_conversation_uses_steps_in_order_or_the_prompt(self):
        self.assertEqual(self.provider._build_steps("hello", {}), ["hello"])
        self.assertEqual(
            self.provider._build_steps("ignored", {"steps_json": '["ask", "recall"]'}),
            ["ask", "recall"],
        )

    def test_invalid_steps_explain_the_required_format(self):
        for steps in ("not json", '{"bad": true}', '["hello", 1]'):
            with (
                self.subTest(steps=steps),
                self.assertRaisesRegex(ValueError, "JSON array of strings"),
            ):
                self.provider._build_steps("ignored", {"steps_json": steps})

    def test_session_id_uses_explicit_value_or_eval_case_and_repeat(self):
        context = {"evaluationId": "eval-1", "testCaseId": "case-1", "repeatIndex": 0}
        self.assertEqual(
            self.provider._session_id(context, {"session_id": "fixed"}), "fixed"
        )
        for index in (0, 2):
            context["repeatIndex"] = index
            self.assertEqual(
                self.provider._session_id(context, {}),
                f"promptfoo-adk-eval-1-case-1-repeat-{index}",
            )
        self.assertEqual(
            self.provider._session_id({}, {}), "promptfoo-adk-local-eval-default-test"
        )

    def test_provider_loaded_by_path_exports_each_span_once_to_the_first_endpoint(self):
        exporter = InMemorySpanExporter()
        endpoint = "http://localhost:7300/"

        def emit(url, name):
            tracer_provider = self.provider._ensure_tracer_provider(url)
            with tracer_provider.get_tracer("example").start_as_current_span(name):
                pass
            tracer_provider.force_flush()

        with (
            patch.object(self.provider.trace, "set_tracer_provider") as install,
            patch.object(
                self.provider, "OTLPSpanExporter", return_value=exporter
            ) as configure,
        ):
            emit(endpoint, "initial")
            emit(endpoint, "repeat")
            with self.assertLogs(level="WARNING") as captured:
                emit("http://localhost:4319", "switched")
        self.assertTrue(any("ignoring request to switch" in m for m in captured.output))
        install.assert_called_once()
        configure.assert_called_once_with(endpoint="http://localhost:7300/v1/traces")
        self.assertEqual(
            [span.name for span in exporter.get_finished_spans()],
            ["initial", "repeat", "switched"],
        )


if __name__ == "__main__":
    unittest.main()
