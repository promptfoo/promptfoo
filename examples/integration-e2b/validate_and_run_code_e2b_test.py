"""Grade trusted code fixtures at the E2B SDK boundary without remote requests."""

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import ANY, create_autospec, patch

import validate_and_run_code_e2b as validator
from e2b_code_interpreter import Sandbox
from e2b_code_interpreter.models import Execution, ExecutionError, Logs


def run_trusted_fixture(program: str, *, language: str, timeout: int) -> Execution:
    # Installed only for the fixed arithmetic fixtures below.
    stdout = io.StringIO()
    with redirect_stdout(stdout):
        exec(program, {})
    return Execution(logs=Logs(stdout=stdout.getvalue().splitlines(keepends=True)))


class SandboxAssertionTest(unittest.TestCase):
    def setUp(self):
        self.context = {
            "id": "case",
            "model": "model",
            "vars": {
                "function_name": "double",
                "test_input": "3",
                "expected_output": 6,
            },
        }
        self.code = "def double(value):\n    return value * 2"
        self.sandbox = create_autospec(Sandbox, instance=True)
        self.sandbox.__enter__.return_value = self.sandbox
        self.sandbox.run_code.return_value = Execution(logs=Logs(stdout=["6\n"]))
        create = patch.object(
            Sandbox, "create", autospec=True, return_value=self.sandbox
        )
        self.create = create.start()
        self.addCleanup(create.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.results = Path(directory.name)
        env = patch.dict(os.environ, {"PROMPTFOO_RESULTS_DIR": directory.name})
        env.start()
        self.addCleanup(env.stop)

    def grade_fixture(self, code: str):
        self.sandbox.run_code.side_effect = run_trusted_fixture
        return validator.get_assert(code, self.context)

    def test_extracted_program_outputs_the_requested_result(self):
        for code in (
            f"Here is the function:\n{self.code}\n\nThis doubles the value.",
            "```python\nimport math\n\ndef double(value):\n"
            "    result = value * 2 + 0.4\n\n    return math.floor(result)\n```",
            "Here is the function:\ndef helper(value):\n    return value * 2\n\n"
            "def double(value):\n    return helper(value)",
            f"{self.code}\n\nprint(double(2))",
        ):
            with self.subTest(code=code):
                result = self.grade_fixture(code)
                self.assertTrue(result["pass"], result["reason"])

    def test_execution_limits_and_cleanup(self):
        self.context["vars"] = {
            "function_name": "square",
            "test_input": "4",
            "expected_output": 16,
        }
        result = self.grade_fixture("def square(x):\n    return x * x")
        self.assertTrue(result["pass"], result["reason"])
        self.create.assert_called_once_with(allow_internet_access=False, timeout=60)
        self.sandbox.run_code.assert_called_once_with(ANY, language="python", timeout=5)
        self.sandbox.__exit__.assert_called_once()

    def test_sdk_error_does_not_retry_without_controls(self):
        self.sandbox.run_code.side_effect = TypeError("unsupported SDK call")
        result = validator.get_assert(self.code, self.context)
        self.assertFalse(result["pass"])
        self.assertNotIn("unsupported SDK call", result["reason"])
        self.sandbox.run_code.assert_called_once()
        self.sandbox.__exit__.assert_called_once()

    def test_creation_failure_is_reported(self):
        self.create.side_effect = RuntimeError("sandbox unavailable")
        result = validator.get_assert(self.code, self.context)
        self.assertFalse(result["pass"])
        self.assertNotIn("sandbox unavailable", result["reason"])
        self.sandbox.run_code.assert_not_called()

    def test_metrics_identify_provider_without_serializing_its_config(self):
        for identity, name in (
            ({"id": "echo", "label": "local-model"}, "local-model"),
            ({"id": "echo"}, "echo"),
            ({}, "unknown"),
        ):
            with self.subTest(provider=identity):
                self.context["provider"] = {
                    **identity,
                    "config": {"apiKey": "test-secret", "basePath": "x" * 300},
                }
                self.assertTrue(validator.get_assert(self.code, self.context)["pass"])
                text = (self.results / f"case_{name}_model.json").read_text()
                self.assertNotIn("test-secret", text)
                self.assertEqual(json.loads(text)["provider"], name)

    def test_wrong_answer_fails(self):
        result = self.grade_fixture("def double(x):\n    return x + 2")
        self.assertFalse(result["pass"])
        self.assertIn("did not match", result["reason"])

    def test_expected_and_unexpected_runtime_errors(self):
        self.sandbox.run_code.return_value = Execution(
            error=ExecutionError("ValueError", "negative input", "traceback")
        )
        self.assertFalse(validator.get_assert(self.code, self.context)["pass"])
        self.context["vars"]["expected_error"] = "ValueError"
        self.create.reset_mock()
        self.assertFalse(validator.get_assert(self.code, self.context)["pass"])
        self.create.assert_not_called()
        self.context["vars"]["expected_error"] = "TypeError"
        self.assertFalse(validator.get_assert(self.code, self.context)["pass"])

    def test_missing_expected_error_fails(self):
        self.context["vars"]["expected_error"] = "ValueError"
        self.assertFalse(validator.get_assert(self.code, self.context)["pass"])

    def test_rejected_code_never_creates_sandbox(self):
        for output in [
            "no code",
            "def double(x):\n    return open('/etc/passwd').read()",
        ]:
            with self.subTest(output=output):
                self.assertFalse(validator.get_assert(output, self.context)["pass"])
        self.create.assert_not_called()


if __name__ == "__main__":
    unittest.main()
