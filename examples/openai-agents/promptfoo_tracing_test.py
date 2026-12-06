#!/usr/bin/env python3

import json
import unittest

from agents.tracing.provider import DefaultTraceProvider
from agents.tracing.span_data import CustomSpanData
from promptfoo_tracing import PromptfooOTLPExporter


class OpaqueCustomValue:
    def __str__(self):
        return "opaque-custom-value"


def export_custom_span(name: str, data: dict):
    provider = DefaultTraceProvider()
    span = provider.create_span(
        CustomSpanData(name, data), parent=provider.create_trace(name="test")
    )
    exporter = PromptfooOTLPExporter(
        "http://localhost:4318", "eval-1", "case-1", "feedfacefeedface"
    )
    otlp = exporter._span_to_otlp(span)
    return otlp["name"], {item["key"]: item["value"] for item in otlp["attributes"]}


class PromptfooTracingTests(unittest.TestCase):
    def test_custom_sandbox_exec_span_exposes_command_attributes(self):
        name, attrs = export_custom_span(
            "run command",
            {
                "sandbox.operation": "exec",
                "command": ["python", "-m", "pytest"],
                "exit_code": 0,
            },
        )
        self.assertEqual(name, "sandbox.exec")
        self.assertEqual(attrs["command"], {"stringValue": "python -m pytest"})
        self.assertEqual(attrs["sandbox.operation"], {"stringValue": "exec"})
        self.assertEqual(attrs["process.exit.code"], {"intValue": "0"})

    def test_custom_codex_command_span_exposes_codex_command(self):
        command = "sed -n '1,40p' AGENTS.md"
        name, attrs = export_custom_span(
            "Codex command execution", {"command": command, "exit_code": 1}
        )
        self.assertEqual(name, "Codex command execution")
        self.assertEqual(attrs["command"], {"stringValue": command})
        self.assertEqual(attrs["codex.command"], {"stringValue": command})
        self.assertEqual(attrs["process.exit.code"], {"intValue": "1"})

    def test_custom_span_data_handles_non_json_values(self):
        value = OpaqueCustomValue()
        _, attrs = export_custom_span(
            "custom", {"opaque": value, "nested": {"value": value}}
        )
        self.assertEqual(attrs["opaque"], {"stringValue": "opaque-custom-value"})
        self.assertEqual(
            json.loads(attrs["nested"]["stringValue"]), {"value": "opaque-custom-value"}
        )


if __name__ == "__main__":
    unittest.main()
