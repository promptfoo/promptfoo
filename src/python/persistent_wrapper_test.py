import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from copy import deepcopy
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.append(str(Path(__file__).resolve().parents[1]))
from python import persistent_wrapper

NUMPY_INSTALLED = importlib.util.find_spec("numpy") is not None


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
    def setUp(self):
        self.trace = SimpleNamespace(
            Status=MagicMock(),
            SpanKind=SimpleNamespace(CLIENT="client"),
            StatusCode=SimpleNamespace(OK="ok", ERROR="error"),
        )
        self.extract = MagicMock()
        self.tracer = MagicMock()
        scope = self.tracer.start_as_current_span.return_value
        self.span = scope.__enter__.return_value
        self.parent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
        modules = {
            "opentelemetry.propagate": SimpleNamespace(extract=self.extract),
            "opentelemetry.trace": self.trace,
        }
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.dict(sys.modules, modules))
        stack.enter_context(patch.object(persistent_wrapper, "_tracer", self.tracer))

    def test_initializes_quietly_and_records_provider_and_usage_attributes(self):
        self.trace.set_tracer_provider = MagicMock()
        self.trace.get_tracer = MagicMock(return_value=self.tracer)
        exporter = MagicMock()
        processor = MagicMock()
        provider = MagicMock()
        modules = {
            "opentelemetry": MagicMock(trace=self.trace),
            "opentelemetry.exporter.otlp.proto.http.trace_exporter": SimpleNamespace(
                OTLPSpanExporter=exporter
            ),
            "opentelemetry.sdk.trace": SimpleNamespace(TracerProvider=provider),
            "opentelemetry.sdk.trace.export": SimpleNamespace(
                SimpleSpanProcessor=processor
            ),
        }
        response = {
            "output": "done",
            "tokenUsage": {"prompt": 10, "completion": 5, "total": 15},
        }
        args = [
            "prompt",
            {"config": {"model": "customer-model"}},
            {"traceparent": self.parent},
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
            stack.enter_context(patch.object(persistent_wrapper, "_tracer", None))
            with redirect_stderr(stderr):
                persistent_wrapper._init_tracing()
                result = persistent_wrapper._traced_call(
                    lambda *_args: deepcopy(response), args, "call_api"
                )

        self.assertEqual(stderr.getvalue(), "")
        self.trace.get_tracer.assert_called_once_with("promptfoo.python.provider")
        exporter.assert_called_once_with(endpoint="http://receiver/v1/traces")
        processor.assert_called_once_with(exporter.return_value)
        provider.return_value.add_span_processor.assert_called_once_with(
            processor.return_value
        )
        self.trace.set_tracer_provider.assert_called_once_with(provider.return_value)
        self.assertEqual(result, response)
        self.extract.assert_called_once_with({"traceparent": self.parent})
        self.tracer.start_as_current_span.assert_called_once_with(
            "python call_api", context=self.extract.return_value, kind="client"
        )
        span = self.span
        span.set_attribute.assert_any_call("promptfoo.provider.type", "python")
        span.set_attribute.assert_any_call("promptfoo.provider.function", "call_api")
        span.set_attribute.assert_any_call("promptfoo.provider.model", "customer-model")
        span.set_attribute.assert_any_call("gen_ai.usage.input_tokens", 10)
        span.set_attribute.assert_any_call("gen_ai.usage.output_tokens", 5)
        span.set_attribute.assert_any_call("promptfoo.usage.total_tokens", 15)
        span.set_attribute.assert_any_call("promptfoo.request.body", "prompt")
        span.set_attribute.assert_any_call("promptfoo.response.body", "done")
        self.trace.Status.assert_called_once_with("ok")
        span.set_status.assert_called_once_with(self.trace.Status.return_value)
        attribute_names = [call.args[0] for call in span.set_attribute.call_args_list]
        self.assertNotIn("gen_ai.system", attribute_names)
        self.assertNotIn("gen_ai.operation.name", attribute_names)
        self.assertNotIn("gen_ai.provider.name", attribute_names)
        self.assertNotIn("gen_ai.request.model", attribute_names)
        self.assertNotIn("gen_ai.usage.total_tokens", attribute_names)

    def test_records_optional_identifiers_and_cache_status(self):
        args = [
            "prompt",
            {"id": "custom"},
            {
                "traceparent": self.parent,
                "evaluationId": "eval-1",
                "testCaseId": "test-2",
            },
        ]
        persistent_wrapper._traced_call(lambda *_: {"cached": False}, args, "call_api")
        span = self.span
        span.set_attribute.assert_any_call("promptfoo.provider.id", "custom")
        span.set_attribute.assert_any_call("promptfoo.eval.id", "eval-1")
        span.set_attribute.assert_any_call("promptfoo.test.id", "test-2")
        span.set_attribute.assert_any_call("promptfoo.cache_hit", False)

    def test_provider_error_keeps_model_identity_and_partial_usage(self):
        options = {"id": "custom", "config": {"model": "chat"}}
        args = ["prompt", options, {"traceparent": self.parent}]
        response = {"error": "busy", "tokenUsage": {"completion": 0}, "cached": False}
        provider = MagicMock(return_value=deepcopy(response))
        result = persistent_wrapper._traced_call(provider, args, "call_api")
        self.assertEqual(result, response)
        provider.assert_called_once_with(*args)
        self.span.set_attribute.assert_any_call("promptfoo.provider.id", "custom")
        self.span.set_attribute.assert_any_call("promptfoo.provider.model", "chat")
        self.span.set_attribute.assert_any_call("gen_ai.usage.output_tokens", 0)
        self.span.set_attribute.assert_any_call("promptfoo.cache_hit", False)
        self.trace.Status.assert_called_once_with("error", "busy")
        self.span.set_status.assert_called_once_with(self.trace.Status.return_value)

    def test_without_parent_does_not_start_a_span(self):
        for args in ([], ["prompt", {}], ["prompt", {}, None], ["prompt", {}, {}]):
            provider = MagicMock(return_value="ok")
            self.assertEqual(
                persistent_wrapper._traced_call(provider, args, "call_api"), "ok"
            )
            provider.assert_called_once_with(*args)
        self.tracer.start_as_current_span.assert_not_called()

    def test_records_numpy_like_output_and_calls_provider_once(self):
        # NumPy scalars are not JSON serializable, but have tolist().
        score = SimpleNamespace(tolist=lambda: 0.75)
        provider = MagicMock(
            return_value={"output": {"label": "positive", "score": score}}
        )
        args = ["prompt", {}, {"traceparent": self.parent}]
        persistent_wrapper._traced_call(provider, args, "call_api")

        provider.assert_called_once()
        self.span.set_attribute.assert_any_call(
            "promptfoo.response.body", '{"label": "positive", "score": 0.75}'
        )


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
