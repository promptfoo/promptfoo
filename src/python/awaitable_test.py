import asyncio
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from python import persistent_wrapper, wrapper

PROVIDER = """
import asyncio

calls = 0

async def answer(prompt, options=None, context=None):
    global calls
    calls += 1
    await asyncio.sleep(0)
    if prompt == "error" or (prompt == "recover" and calls == 1):
        raise ValueError("provider failed")
    return {"output": prompt, "calls": calls}

def decorated(prompt, options=None, context=None):
    return answer(prompt, options, context)

class Provider:
    async def __call__(self, prompt, options=None, context=None):
        return await answer(prompt, options, context)

call_api = Provider()

class Answer:
    def __init__(self, prompt):
        self.prompt = prompt

    def __await__(self):
        return answer(self.prompt).__await__()

def custom_awaitable(prompt):
    return Answer(prompt)
"""


class TestAwaitableProviders(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.script = Path(self.temp.name) / "provider.py"
        self.script.write_text(PROVIDER, encoding="utf-8")
        self.module = persistent_wrapper.load_user_module(str(self.script))

    def call(self, mode: str, name: str, prompt: str):
        if mode == "persistent":
            return persistent_wrapper.call_method(
                persistent_wrapper.get_callable(self.module, name), [prompt]
            )
        with contextlib.redirect_stdout(io.StringIO()):
            return wrapper.call_method(str(self.script), name, prompt)

    def test_decorated_async_function(self) -> None:
        for mode in ("legacy", "persistent"):
            with self.subTest(mode=mode):
                self.assertEqual(
                    self.call(mode, "decorated", "hello"),
                    {"output": "hello", "calls": 1},
                )

    def test_async_callable_object(self) -> None:
        for mode in ("legacy", "persistent"):
            with self.subTest(mode=mode):
                self.assertEqual(
                    self.call(mode, "call_api", "hello"),
                    {"output": "hello", "calls": 1},
                )

    def test_custom_awaitable(self) -> None:
        for mode in ("legacy", "persistent"):
            with self.subTest(mode=mode):
                self.assertEqual(
                    self.call(mode, "custom_awaitable", "hello"),
                    {"output": "hello", "calls": 1},
                )

    def test_async_errors_propagate_without_replaying(self) -> None:
        for mode in ("legacy", "persistent"):
            with (
                self.subTest(mode=mode),
                self.assertRaisesRegex(ValueError, "provider failed"),
            ):
                self.call(mode, "decorated", "error")
        self.assertEqual(self.module.calls, 1)

    @contextlib.contextmanager
    def tracing_context(self):
        span = MagicMock()
        tracer = MagicMock()
        tracer.start_as_current_span.return_value.__enter__.return_value = span
        propagate = ModuleType("opentelemetry.propagate")
        propagate.extract = MagicMock(return_value=object())
        trace = ModuleType("opentelemetry.trace")
        trace.SpanKind = SimpleNamespace(CLIENT="client")
        trace.Status = MagicMock()
        trace.StatusCode = SimpleNamespace(OK="ok", ERROR="error")
        with (
            patch.dict(
                sys.modules,
                {"opentelemetry.propagate": propagate, "opentelemetry.trace": trace},
            ),
            patch.object(persistent_wrapper, "_tracer", tracer),
            patch.object(persistent_wrapper, "_tracing_enabled", True),
        ):
            yield span, tracer, propagate

    def test_traced_worker_preserves_the_first_provider_error(self) -> None:
        request = Path(self.temp.name) / "traced-request.json"
        response = Path(self.temp.name) / "traced-response.json"
        request.write_text(
            json.dumps(["recover", {}, {"traceparent": "parent"}]), encoding="utf-8"
        )
        for name in ("decorated", "call_api"):
            for tracing_failure in (None, "record_exception", "span_exit"):
                with (
                    self.subTest(name=name, tracing_failure=tracing_failure),
                    self.tracing_context() as (span, tracer, _propagate),
                    contextlib.redirect_stdout(io.StringIO()),
                    contextlib.redirect_stderr(io.StringIO()),
                ):
                    self.module.calls = 0
                    if tracing_failure == "record_exception":
                        span.record_exception.side_effect = RuntimeError("span failed")
                    elif tracing_failure == "span_exit":
                        tracer.start_as_current_span.return_value.__exit__.side_effect = RuntimeError(
                            "span exit failed"
                        )
                    persistent_wrapper.handle_call(
                        f"CALL|{name}|{request}|{response}", self.module, name
                    )
                    result = json.loads(response.read_text(encoding="utf-8"))
                    self.assertEqual(result["type"], "error")
                    self.assertEqual(result["error"], "provider failed")
                    self.assertEqual(self.module.calls, 1)

    def test_span_exit_failure_does_not_replay_a_cancelled_provider(self) -> None:
        for exception in (asyncio.CancelledError(), KeyboardInterrupt(), SystemExit()):
            with (
                self.subTest(exception=type(exception)),
                self.tracing_context() as (_, tracer, _),
            ):
                tracer.start_as_current_span.return_value.__exit__.side_effect = (
                    RuntimeError("span exit failed")
                )

                async def cancel():
                    raise exception

                provider = MagicMock(side_effect=lambda *_: cancel())
                with self.assertRaises(type(exception)) as raised:
                    persistent_wrapper._traced_call(
                        provider, ["hello", {}, {"traceparent": "parent"}], "call_api"
                    )
                self.assertIs(raised.exception, exception)
                provider.assert_called_once()

    def test_tracing_setup_failure_calls_the_provider_once(self) -> None:
        for failure in ("extract", "span_enter"):
            with (
                self.subTest(failure=failure),
                self.tracing_context() as (_span, tracer, propagate),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                self.module.calls = 0
                target = (
                    propagate.extract
                    if failure == "extract"
                    else tracer.start_as_current_span.return_value.__enter__
                )
                target.side_effect = RuntimeError("tracing unavailable")
                result = persistent_wrapper._traced_call(
                    self.module.decorated,
                    ["hello", {}, {"traceparent": "parent"}],
                    "decorated",
                )
                self.assertEqual(result, {"output": "hello", "calls": 1})
                self.assertEqual(self.module.calls, 1)

    def test_late_tracing_failure_retains_the_completed_provider_result(self) -> None:
        for failure in ("response_attribute", "span_exit"):
            with (
                self.subTest(failure=failure),
                self.tracing_context() as (span, tracer, _propagate),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                self.module.calls = 0
                if failure == "span_exit":
                    tracer.start_as_current_span.return_value.__exit__.side_effect = (
                        RuntimeError("span exit failed")
                    )
                else:

                    def record_attribute(name, value):
                        if name == "promptfoo.response.body":
                            raise RuntimeError("response attribute failed")

                    span.set_attribute.side_effect = record_attribute
                result = persistent_wrapper._traced_call(
                    self.module.call_api,
                    ["hello", {}, {"traceparent": "parent"}],
                    "call_api",
                )
                self.assertEqual(result, {"output": "hello", "calls": 1})
                self.assertEqual(self.module.calls, 1)

    def test_legacy_worker_writes_resolved_result(self) -> None:
        request = Path(self.temp.name) / "request.json"
        response = Path(self.temp.name) / "response.json"
        request.write_text(json.dumps(["hello", {}, {}]), encoding="utf-8")
        completed = subprocess.run(
            [
                sys.executable,
                wrapper.__file__,
                str(self.script),
                "call_api",
                str(request),
                str(response),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertNotIn("never awaited", completed.stderr)
        self.assertEqual(
            json.loads(response.read_text(encoding="utf-8")),
            {"type": "final_result", "data": {"output": "hello", "calls": 1}},
        )

    def test_persistent_worker_resolves_each_call(self) -> None:
        request = Path(self.temp.name) / "request.json"
        response = Path(self.temp.name) / "response.json"
        request.write_text(json.dumps(["hello", {}, {}]), encoding="utf-8")
        completed = subprocess.run(
            [sys.executable, persistent_wrapper.__file__, str(self.script), "call_api"],
            input=(
                f"CALL|call_api|{request}|{response}\n"
                f"CALL|decorated|{request}|{response}\nSHUTDOWN\n"
            ),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(completed.stdout.count(f"DONE|{response}"), 2)
        self.assertNotIn("never awaited", completed.stderr)
        self.assertEqual(
            json.loads(response.read_text(encoding="utf-8")),
            {"type": "result", "data": {"output": "hello", "calls": 2}},
        )


if __name__ == "__main__":
    unittest.main()
