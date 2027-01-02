import importlib.util
import io
import json
import os
import py_compile
import sys
import tempfile
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.append(str(Path(__file__).resolve().parents[1]))
from python import persistent_wrapper

NUMPY_INSTALLED = importlib.util.find_spec("numpy") is not None


class TestMixedCase(unittest.TestCase):
    def test_loads_actual_mixed_case_file(self) -> None:
        """An actual mixed-case source file is loaded with SourceFileLoader."""
        with tempfile.TemporaryDirectory() as temp_dir:
            script_path = os.path.join(temp_dir, "provider.PY")
            with open(script_path, "w", encoding="utf-8") as f:
                f.write("def test_func(x):\n    return x * 3\n")

            module = persistent_wrapper.load_user_module(script_path)
            self.assertEqual(module.test_func(4), 12)

    def test_mixed_case_module_exposes_cached_global(self) -> None:
        """Mixed-case modules retain the standard __cached__ global."""
        with tempfile.TemporaryDirectory() as temp_dir:
            script_path = os.path.join(temp_dir, "provider.PY")
            with open(script_path, "w", encoding="utf-8") as f:
                f.write("def cached():\n    return __cached__\n")

            module = persistent_wrapper.load_user_module(script_path)
            self.assertIsNone(module.cached())

    def test_loads_compiled_python_provider(self) -> None:
        """Compiled providers retain importlib's SourcelessFileLoader path."""
        with tempfile.TemporaryDirectory() as temp_dir:
            source_path = os.path.join(temp_dir, "provider.py")
            compiled_path = os.path.join(temp_dir, "provider.pyc")
            with open(source_path, "w", encoding="utf-8") as f:
                f.write("def test_func(x):\n    return x * 4\n")
            py_compile.compile(source_path, cfile=compiled_path, doraise=True)

            module = persistent_wrapper.load_user_module(compiled_path)
            self.assertEqual(module.test_func(3), 12)

    def test_normalizes_mixed_case_reference(self) -> None:
        """A mixed-case reference can resolve an existing lowercase source file."""
        with tempfile.TemporaryDirectory() as temp_dir:
            lowercase_path = os.path.join(temp_dir, "provider.py")
            with open(lowercase_path, "w", encoding="utf-8") as f:
                f.write("def test_func(x):\n    return x + 1\n")

            module = persistent_wrapper.load_user_module(lowercase_path[:-3] + ".PY")
            self.assertEqual(module.test_func(1), 2)

    def test_rejects_non_python_source(self) -> None:
        """Only Python source extensions may be loaded as executable modules."""
        with tempfile.TemporaryDirectory() as temp_dir:
            text_path = os.path.join(temp_dir, "provider.txt")
            with open(text_path, "w", encoding="utf-8") as f:
                f.write("def test_func(x):\n    return x\n")

            with self.assertRaises(ImportError):
                persistent_wrapper.load_user_module(text_path)


class TestMissingCallable(unittest.TestCase):
    def test_suggests_renames_and_typos(self):
        for name, suggestion in [
            ("get_api", "Did you mean to rename 'get_api' to 'call_api'"),
            ("api", "Did you mean to rename 'api' to 'call_api'"),
            ("call_apii", "Did you mean 'call_apii'"),
        ]:
            with self.subTest(name=name):
                module = ModuleType("provider")
                setattr(module, name, lambda: None)
                with self.assertRaisesRegex(AttributeError, suggestion):
                    persistent_wrapper.get_callable(module, "call_api")

    def test_lists_unrelated_functions_without_suggesting_them(self):
        module = ModuleType("provider")
        module.unrelated = lambda: None
        with self.assertRaises(AttributeError) as error:
            persistent_wrapper.get_callable(module, "call_api")
        message = str(error.exception)
        self.assertIn("'call_api' not found", message)
        self.assertIn("Available functions in your module: unrelated", message)
        self.assertNotIn("Did you mean", message)


class TestTracing(unittest.TestCase):
    def test_initializes_quietly_and_records_provider_and_usage_attributes(self):
        trace = MagicMock(
            SpanKind=SimpleNamespace(CLIENT="client"),
            StatusCode=SimpleNamespace(OK="ok", ERROR="error"),
        )
        exporter = MagicMock()
        processor = MagicMock()
        provider = MagicMock()
        tracer = trace.get_tracer.return_value
        span = tracer.start_as_current_span.return_value.__enter__.return_value
        modules = {
            "opentelemetry": MagicMock(trace=trace),
            "opentelemetry.exporter.otlp.proto.http.trace_exporter": SimpleNamespace(
                OTLPSpanExporter=exporter
            ),
            "opentelemetry.sdk.trace": SimpleNamespace(TracerProvider=provider),
            "opentelemetry.sdk.trace.export": SimpleNamespace(
                SimpleSpanProcessor=processor
            ),
            "opentelemetry.propagate": MagicMock(),
            "opentelemetry.trace": trace,
        }
        response = {
            "output": "done",
            "tokenUsage": {"prompt": 10, "completion": 5, "total": 15},
        }
        args = [
            "prompt",
            {"config": {"model": "customer-model"}},
            {"traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"},
        ]
        stderr = io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(patch.dict(sys.modules, modules))
            stack.enter_context(
                patch.dict(
                    os.environ,
                    PROMPTFOO_ENABLE_OTEL="true",
                    OTEL_EXPORTER_OTLP_ENDPOINT="http://receiver/",
                )
            )
            stack.enter_context(
                patch.multiple(persistent_wrapper, _tracer=None, _tracing_enabled=False)
            )
            with redirect_stderr(stderr):
                persistent_wrapper._init_tracing()
                result = persistent_wrapper._traced_call(
                    lambda *_args: response.copy(), args, "call_api"
                )

        self.assertEqual(stderr.getvalue(), "")
        exporter.assert_called_once_with(endpoint="http://receiver/v1/traces")
        processor.assert_called_once_with(exporter.return_value)
        provider.return_value.add_span_processor.assert_called_once_with(
            processor.return_value
        )
        trace.set_tracer_provider.assert_called_once_with(provider.return_value)
        self.assertEqual(result, response)
        span.set_attribute.assert_any_call("promptfoo.provider.type", "python")
        span.set_attribute.assert_any_call("promptfoo.provider.function", "call_api")
        span.set_attribute.assert_any_call("promptfoo.provider.model", "customer-model")
        span.set_attribute.assert_any_call("gen_ai.usage.input_tokens", 10)
        span.set_attribute.assert_any_call("gen_ai.usage.output_tokens", 5)
        span.set_attribute.assert_any_call("promptfoo.usage.total_tokens", 15)
        attribute_names = [call.args[0] for call in span.set_attribute.call_args_list]
        self.assertNotIn("gen_ai.system", attribute_names)
        self.assertNotIn("gen_ai.operation.name", attribute_names)
        self.assertNotIn("gen_ai.provider.name", attribute_names)
        self.assertNotIn("gen_ai.request.model", attribute_names)
        self.assertNotIn("gen_ai.usage.total_tokens", attribute_names)

    def test_records_numpy_like_output_and_calls_provider_once(self):
        trace = SimpleNamespace(
            SpanKind=SimpleNamespace(CLIENT="client"),
            Status=MagicMock(),
            StatusCode=SimpleNamespace(OK="ok", ERROR="error"),
        )
        tracer = MagicMock()
        span = tracer.start_as_current_span.return_value.__enter__.return_value
        # NumPy scalars are not JSON serializable, but have tolist().
        score = SimpleNamespace(tolist=lambda: 0.75)
        provider = MagicMock(
            return_value={"output": {"label": "positive", "score": score}}
        )
        args = [
            "prompt",
            {},
            {"traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"},
        ]
        modules = {"opentelemetry.propagate": MagicMock(), "opentelemetry.trace": trace}
        with ExitStack() as stack:
            stack.enter_context(patch.dict(sys.modules, modules))
            stack.enter_context(
                patch.multiple(
                    persistent_wrapper, _tracer=tracer, _tracing_enabled=True
                )
            )
            persistent_wrapper._traced_call(provider, args, "call_api")

        provider.assert_called_once()
        span.set_attribute.assert_any_call(
            "promptfoo.response.body", '{"label": "positive", "score": 0.75}'
        )


class TestTracedCallExecution(unittest.TestCase):
    """Tracing failures must never replay a provider invocation."""

    def setUp(self) -> None:
        self.tracer = MagicMock()
        self.manager = self.tracer.start_as_current_span.return_value
        self.span = self.manager.__enter__.return_value
        self.args = [
            "prompt",
            {},
            {"traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01"},
        ]
        stack = ExitStack()
        self.addCleanup(stack.close)
        modules = {
            "opentelemetry.propagate": MagicMock(),
            "opentelemetry.trace": MagicMock(),
        }
        stack.enter_context(patch.dict(sys.modules, modules))
        stack.enter_context(
            patch.multiple(
                persistent_wrapper, _tracer=self.tracer, _tracing_enabled=True
            )
        )
        stack.enter_context(redirect_stderr(io.StringIO()))

    def assert_single_call(self, result=None, error=None, asynchronous=False) -> None:
        provider = MagicMock(return_value=result, side_effect=error)

        async def async_provider(*args):
            return provider(*args)

        method = async_provider if asynchronous else provider
        if error is None:
            self.assertIs(
                persistent_wrapper._traced_call(method, self.args, "call_api"), result
            )
        else:
            with self.assertRaises(type(error)) as raised:
                persistent_wrapper._traced_call(method, self.args, "call_api")
            self.assertIs(raised.exception, error)
        provider.assert_called_once_with(*self.args)

    def test_provider_errors_are_not_retried(self) -> None:
        for operation in (
            None,
            self.span.record_exception,
            self.span.set_status,
            self.manager.__exit__,
        ):
            if operation is not None:
                operation.side_effect = RuntimeError("telemetry failed")
            for asynchronous in (False, True):
                with self.subTest(operation=operation, asynchronous=asynchronous):
                    self.assert_single_call(
                        error=ValueError("provider failed"), asynchronous=asynchronous
                    )
            if operation is not None:
                operation.side_effect = None

    def test_process_control_exceptions_are_not_retried(self) -> None:
        for failure in (None, RuntimeError("span exit failed")):
            self.manager.__exit__.side_effect = failure
            for error in (KeyboardInterrupt(), SystemExit()):
                with self.subTest(failure=failure, error=error):
                    self.assert_single_call(error=error)

    def test_completed_result_survives_telemetry_errors(self) -> None:
        def fail_on_response(name, _value):
            if name == "promptfoo.response.body":
                raise RuntimeError("response attribute failed")

        for operation, failure in (
            (self.span.set_attribute, fail_on_response),
            (self.span.set_status, RuntimeError("span status failed")),
            (self.manager.__exit__, RuntimeError("span exit failed")),
        ):
            operation.side_effect = failure
            for asynchronous in (False, True):
                with self.subTest(operation=operation, asynchronous=asynchronous):
                    self.assert_single_call(
                        result={"output": "done"}, asynchronous=asynchronous
                    )
            operation.side_effect = None

    def test_completed_none_result_is_not_retried(self) -> None:
        self.manager.__exit__.side_effect = RuntimeError("span exit failed")
        self.assert_single_call()

    def test_setup_failure_falls_back_once(self) -> None:
        for operation in (self.manager.__enter__, self.span.set_attribute):
            with self.subTest(operation=operation):
                operation.side_effect = RuntimeError("setup failed")
                self.assert_single_call(result={"output": "done"})
                operation.side_effect = None

    def test_untraced_calls_execute_once(self) -> None:
        with patch.object(persistent_wrapper, "_tracing_enabled", False):
            self.assert_single_call()
        self.args[2] = {}
        self.assert_single_call()
        self.tracer.start_as_current_span.assert_not_called()


class TestWorkerProtocol(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.script = Path(temp.name, "provider.py")
        self.request = Path(temp.name, "request.json")
        self.response = Path(temp.name, "response.json")
        self.request.write_text("[5, 2]")
        self.script.write_text(
            """
print("loading", end="")

def legacy(a, b):
    return a - b

class Provider:
    @classmethod
    async def render(cls, a, b):
        print("working", end="")
        return {"output": f"{cls.__name__} {a}{b}"}

def unserializable(a, b):
    return {a, b}


def fail(a, b):
    raise ValueError("provider failed")


def numpy_like(a, b):
    from types import SimpleNamespace

    # NumPy scalars and arrays are not JSON serializable, but have tolist().
    return {
        "tokenUsage": {"total": SimpleNamespace(tolist=lambda: a)},
        "metadata": {"probs": SimpleNamespace(tolist=lambda: [0.25, 0.75])},
    }


def numpy_values(a, b):
    import numpy as np

    return {
        "pass": np.bool_(True),
        "score": np.float32(0.25),
        "tokenUsage": {"total": np.int64(a)},
        "metadata": {"probs": np.array([0.25, 0.75], dtype=np.float32)},
    }
"""
        )
        self.stdout = io.StringIO()
        self.stderr = io.StringIO()
        self.argv = ["persistent_wrapper.py", str(self.script), "legacy"]
        path_patch = patch.object(sys, "path", sys.path.copy())
        path_patch.start()
        self.addCleanup(path_patch.stop)

    def run_worker(self, *commands):
        stdin = io.StringIO("".join(command + "\n" for command in commands))
        with patch.multiple(sys, argv=self.argv, stdin=stdin):
            with redirect_stdout(self.stdout), redirect_stderr(self.stderr):
                persistent_wrapper.main()

    def read_response(self):
        markers = [
            line
            for line in self.stdout.getvalue().splitlines()
            if line.startswith("DONE|")
        ]
        self.assertEqual(markers, [f"DONE|{self.response}"])
        return json.loads(self.response.read_text(encoding="utf-8"))

    def test_exits_when_arguments_missing(self):
        self.argv = ["persistent_wrapper.py"]
        with self.assertRaises(SystemExit) as error:
            self.run_worker()
        self.assertEqual(error.exception.code, 1)
        self.assertIn("Usage:", self.stderr.getvalue())

    def test_exits_when_script_missing(self):
        self.script.unlink()
        with self.assertRaises(FileNotFoundError):
            persistent_wrapper.load_user_module(self.script)
        with self.assertRaises(SystemExit) as error:
            self.run_worker()
        self.assertEqual(error.exception.code, 1)
        self.assertIn("Failed to load module", self.stderr.getvalue())

    def test_rejects_unsupported_file_extension(self):
        with self.assertRaisesRegex(ImportError, "Cannot load module"):
            persistent_wrapper.load_user_module(self.request)

    def test_ready_and_done_survive_partial_stdout_from_import_and_async_call(self):
        # #10097: Node matches control markers at the start of a line.
        self.request.write_text('["🎉", "中文"]', encoding="utf-8")
        self.run_worker(f"CALL|Provider.render|{self.request}|{self.response}")
        self.assertIn("READY", self.stdout.getvalue().splitlines())
        self.assertIn("🎉中文", self.response.read_text(encoding="utf-8"))
        self.assertEqual(
            self.read_response(),
            {"type": "result", "data": {"output": "Provider 🎉中文"}},
        )

    def test_legacy_call_uses_default_function_imported_from_sibling(self):
        self.script.rename(self.script.with_name("promptfoo_worker_sibling.py"))
        self.addCleanup(sys.modules.pop, "promptfoo_worker_sibling", None)
        self.script.write_text("from promptfoo_worker_sibling import legacy")
        self.run_worker(f"CALL|{self.request}|{self.response}")
        self.assertEqual(self.read_response(), {"type": "result", "data": 3})

    def test_shutdown_stops_processing(self):
        self.run_worker("SHUTDOWN", f"CALL|legacy|{self.request}|{self.response}")
        self.assertIn("READY", self.stdout.getvalue().splitlines())
        self.assertFalse(self.response.exists())

    def test_reports_invalid_commands_without_signaling_done(self):
        self.run_worker("UNKNOWN", "CALL|only_two_parts")
        self.assertIn("Unknown command", self.stderr.getvalue())
        self.assertIn("Invalid CALL command format", self.stderr.getvalue())
        self.assertNotIn("DONE", self.stdout.getvalue())

    def test_reports_missing_function_in_response(self):
        self.run_worker(f"CALL|missing|{self.request}|{self.response}")
        response = self.read_response()
        self.assertEqual(response["type"], "error")
        self.assertIn("'missing' not found", response["error"])

    def test_serialization_error_replaces_partial_response(self):
        self.run_worker(f"CALL|unserializable|{self.request}|{self.response}")
        response = self.read_response()
        self.assertEqual(response["type"], "error")
        self.assertIn("not JSON serializable", response["error"])
        self.assertIn(response["error"], response["traceback"])
        self.assertIn(response["error"], self.stderr.getvalue())

    def test_writes_numpy_like_values_as_json(self):
        self.run_worker(f"CALL|numpy_like|{self.request}|{self.response}")
        self.assertEqual(
            self.read_response(),
            {
                "type": "result",
                "data": {
                    "tokenUsage": {"total": 5},
                    "metadata": {"probs": [0.25, 0.75]},
                },
            },
        )

    @unittest.skipUnless(NUMPY_INSTALLED, "numpy is not installed")
    def test_writes_numpy_values_as_json(self):
        self.run_worker(f"CALL|numpy_values|{self.request}|{self.response}")
        self.assertEqual(
            self.read_response()["data"],
            {
                "pass": True,
                "score": 0.25,
                "tokenUsage": {"total": 5},
                "metadata": {"probs": [0.25, 0.75]},
            },
        )

    def test_reports_provider_error_in_response(self):
        self.run_worker(f"CALL|fail|{self.request}|{self.response}")
        response = self.read_response()
        self.assertEqual(response["type"], "error")
        self.assertIn("provider failed", response["error"])

    def test_waits_for_response_to_be_readable_before_signaling_done(self):
        read_attempts = []
        original_open = open

        def delayed_open(path, mode="r", **kwargs):
            if Path(path) == self.response and mode == "r":
                read_attempts.append(self.stdout.getvalue())
                if len(read_attempts) < 3:
                    raise OSError("file still locked")
            return original_open(path, mode, **kwargs)

        with patch("builtins.open", delayed_open), patch("time.sleep") as sleep:
            self.run_worker(f"CALL|legacy|{self.request}|{self.response}")

        self.assertEqual(len(read_attempts), 3)
        self.assertNotIn("DONE", read_attempts[-1])
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(self.read_response(), {"type": "result", "data": 3})


if __name__ == "__main__":
    unittest.main()
