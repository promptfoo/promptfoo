import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from python import persistent_wrapper, wrapper

PROVIDER = """
import asyncio

calls = 0

async def answer(prompt, options=None, context=None):
    global calls
    calls += 1
    await asyncio.sleep(0)
    if prompt == "error":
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
