import asyncio
import json
import os
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path


class EchoHandler(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        for line in self.rfile:
            self.wfile.write(line)
            self.wfile.flush()


class TestPersistentWorkerLoop(unittest.TestCase):
    def run_worker(
        self,
        directory: Path,
        source: str,
        prompts=(),
        *,
        calls=None,
        extra_env=None,
    ):
        script = directory / "provider.py"
        script.write_text(source, encoding="utf-8")
        if calls is None:
            calls = [("call_api", [prompt, {}, {}]) for prompt in prompts]
        else:
            calls = list(calls)

        commands = []
        responses = []
        for index, (function_name, args) in enumerate(calls):
            request = directory / f"request-{index}.json"
            response = directory / f"response-{index}.json"
            request.write_text(json.dumps(args), encoding="utf-8")
            commands.append(f"CALL|{function_name}|{request}|{response}\n")
            responses.append(response)

        worker_env = os.environ.copy()
        worker_env["PROMPTFOO_ENABLE_OTEL"] = "false"
        if extra_env:
            worker_env.update(extra_env)

        completed = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).with_name("persistent_wrapper.py")),
                str(script),
                calls[0][0] if calls else "call_api",
            ],
            input="".join(commands) + "SHUTDOWN\n",
            capture_output=True,
            text=True,
            env=worker_env,
            check=False,
            timeout=20,
        )
        self.assertEqual(
            completed.returncode,
            0,
            f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
        )
        self.assertEqual(
            completed.stdout.count("DONE|"),
            len(calls),
            completed.stdout,
        )
        self.assertNotIn("Task was destroyed", completed.stderr)
        self.assertNotIn("was never awaited", completed.stderr)
        return [json.loads(path.read_text(encoding="utf-8")) for path in responses]

    def test_preserves_import_time_loop_for_synchronous_providers(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
try:
    initialization_loop = asyncio.get_event_loop()
except RuntimeError:
    initialization_loop = asyncio.new_event_loop()
    asyncio.set_event_loop(initialization_loop)
result = initialization_loop.create_future()
result.set_result("initialized result")
def call_api(prompt, options, context):
    return {"output": asyncio.get_event_loop().run_until_complete(result)}
""",
                ["first", "second"],
            )
        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "initialized result"}}] * 2,
        )

    def test_replaces_an_import_time_loop_that_was_closed(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
initialization_loop = asyncio.new_event_loop()
asyncio.set_event_loop(initialization_loop)
initialization_loop.close()
async def call_api(prompt, options, context):
    await asyncio.sleep(0)
    return {"output": prompt}
""",
                ["first", "second"],
            )
        self.assertEqual(
            results,
            [
                {"type": "result", "data": {"output": prompt}}
                for prompt in ("first", "second")
            ],
        )

    def test_preserves_pending_import_time_state_for_async_providers(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
future = loop.create_future()
loop.call_soon(future.set_result, "import-time result")
async def call_api(prompt, options, context):
    return {"output": await future}
""",
                ["first", "second"],
            )
        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "import-time result"}}] * 2,
        )

    def test_sync_provider_can_close_its_own_loop_before_shutdown(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
def call_api(prompt, options, context):
    asyncio.get_event_loop().close()
    return {"output": "closed"}
""",
                ["close"],
            )
        self.assertEqual(results, [{"type": "result", "data": {"output": "closed"}}])

    def test_registers_the_loop_for_subprocess_providers(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
import sys
if sys.platform != "win32" and hasattr(asyncio, "SafeChildWatcher"):
    asyncio.get_event_loop_policy().set_child_watcher(asyncio.SafeChildWatcher())
async def call_api(prompt, options, context):
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", "print('subprocess result')", stdout=asyncio.subprocess.PIPE
    )
    stdout, _ = await process.communicate()
    return {"output": stdout.decode().strip()}
""",
                ["first", "second"],
            )
        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "subprocess result"}}] * 2,
        )

    @unittest.skipUnless(
        sys.platform != "win32" and hasattr(asyncio, "SafeChildWatcher"),
        "SafeChildWatcher is unavailable on this platform or Python version",
    )
    def test_preserves_pending_child_watcher_handlers_with_warnings_as_errors(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
import atexit
import os
import signal
import sys
import warnings

# This compatibility case deliberately selects the deprecated watcher.
with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)
    asyncio.get_event_loop_policy().set_child_watcher(asyncio.SafeChildWatcher())

process = None

def cleanup():
    if process is not None and process.returncode is None:
        try:
            os.kill(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            os.waitpid(process.pid, 0)
        except ChildProcessError:
            pass

atexit.register(cleanup)

async def call_api(prompt, options, context):
    global process
    if prompt == "start":
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)
            process = await asyncio.create_subprocess_exec(
                sys.executable,
                "-c",
                "import sys; sys.stdin.buffer.read(1); print('child completed', flush=True)",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
            )
        return {
            "output": "child started",
            "pid": process.pid,
            "pending": process.returncode is None,
        }
    if prompt == "provider warning":
        # The same warning text from provider code must still propagate.
        warnings.warn(
            "A loop is being detached from a child watcher with pending handlers",
            RuntimeWarning,
        )
        return {"output": "provider warning was incorrectly ignored"}
    stdout, _ = await process.communicate(b"x")
    return {
        "output": stdout.decode().strip(),
        "pid": process.pid,
        "returncode": process.returncode,
    }
""",
                ["start", "provider warning", "finish"],
                extra_env={"PYTHONWARNINGS": "error"},
            )

        self.assertEqual(
            [result["type"] for result in results],
            ["result", "error", "result"],
            results,
        )
        self.assertEqual(results[0]["data"]["output"], "child started")
        self.assertIs(results[0]["data"]["pending"], True)
        self.assertEqual(
            results[1]["error"],
            "A loop is being detached from a child watcher with pending handlers",
        )
        self.assertIn("provider.py", results[1]["traceback"])
        self.assertIn("warnings.warn(", results[1]["traceback"])
        self.assertNotIn("attach_loop", results[1]["traceback"])
        self.assertEqual(
            results[2],
            {
                "type": "result",
                "data": {
                    "output": "child completed",
                    "pid": results[0]["data"]["pid"],
                    "returncode": 0,
                },
            },
        )

    def test_shuts_down_a_loop_without_executor_shutdown_support(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "legacy-loop.json"
            source = """
import asyncio
import json
from pathlib import Path

events = []

class LegacyLoop(asyncio.SelectorEventLoop):
    shutdown_default_executor = None

    async def shutdown_asyncgens(self):
        events.append("shutdown_asyncgens")
        await super().shutdown_asyncgens()

    def close(self):
        super().close()
        Path(__MARKER__).write_text(
            json.dumps({"events": events, "closed": self.is_closed()}),
            encoding="utf-8",
        )

class LegacyPolicy(asyncio.DefaultEventLoopPolicy):
    def new_event_loop(self):
        events.append("created")
        return LegacyLoop()

asyncio.set_event_loop_policy(LegacyPolicy())

async def call_api(prompt, options, context):
    await asyncio.sleep(0)
    return {
        "output": "async result",
        "uses_legacy_loop": isinstance(asyncio.get_running_loop(), LegacyLoop),
    }
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["hello"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"output": "async result", "uses_legacy_loop": True},
                }
            ],
        )
        self.assertEqual(
            state,
            {"events": ["created", "shutdown_asyncgens"], "closed": True},
        )

    def test_reuses_an_async_connection_across_calls(self) -> None:
        with socketserver.ThreadingTCPServer(("127.0.0.1", 0), EchoHandler) as server:
            server.daemon_threads = True
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with tempfile.TemporaryDirectory() as temp:
                    results = self.run_worker(
                        Path(temp),
                        f"""
import asyncio
connection = None
async def call_api(prompt, options, context):
    global connection
    if connection is None:
        connection = await asyncio.open_connection("127.0.0.1", {server.server_address[1]})
    reader, writer = connection
    writer.write((prompt + "\\n").encode())
    await writer.drain()
    output = (await reader.readline()).decode().strip()
    if prompt == "close":
        writer.close()
        await writer.wait_closed()
    return {{"output": output}}
""",
                        ["first", "second", "close"],
                    )
                self.assertEqual(
                    results,
                    [
                        {"type": "result", "data": {"output": prompt}}
                        for prompt in ("first", "second", "close")
                    ],
                )
            finally:
                server.shutdown()
                thread.join()

    def test_background_work_survives_calls_and_is_cancelled_on_shutdown(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "cancelled.txt"
            results = self.run_worker(
                directory,
                f"""
import asyncio
from pathlib import Path
task = None
async def background():
    try:
        await asyncio.Future()
    finally:
        Path({str(marker)!r}).write_text("closed", encoding="utf-8")
async def call_api(prompt, options, context):
    global task
    if task is None:
        task = asyncio.create_task(background())
        await asyncio.sleep(0)
    if prompt == "fail":
        raise ValueError("expected error")
    return {{"output": "running" if not task.done() else "cancelled"}}
""",
                ["first", "fail", "second"],
            )
            self.assertEqual(
                results[0], {"type": "result", "data": {"output": "running"}}
            )
            self.assertEqual(results[1]["type"], "error")
            self.assertEqual(results[1]["error"], "expected error")
            self.assertEqual(
                results[2], {"type": "result", "data": {"output": "running"}}
            )
            self.assertEqual(marker.read_text(encoding="utf-8"), "closed")

    def test_starts_with_warnings_as_errors_without_suppressing_provider_warnings(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import warnings

def call_api(prompt, options, context):
    if prompt == "warn":
        warnings.warn(
            "provider warning must remain an error",
            DeprecationWarning,
        )
    return {"output": prompt}
""",
                ["first", "warn", "second"],
                extra_env={"PYTHONWARNINGS": "error"},
            )

        self.assertEqual(
            results[0],
            {"type": "result", "data": {"output": "first"}},
        )
        self.assertEqual(results[1]["type"], "error")
        self.assertEqual(
            results[1]["error"],
            "provider warning must remain an error",
        )
        self.assertIn(
            "DeprecationWarning",
            results[1]["traceback"],
        )
        self.assertEqual(
            results[2],
            {"type": "result", "data": {"output": "second"}},
        )

    def test_leaves_an_imported_running_loop_owned_by_its_provider(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "provider-loop-cleanup.json"
            source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

cleanup_marker = Path(__CLEANUP_MARKER__)
provider_loop = asyncio.new_event_loop()
asyncio.set_event_loop(provider_loop)
started = threading.Event()
provider_thread = threading.Thread(
    target=provider_loop.run_forever,
    daemon=True,
)

def cleanup():
    state = {
        "running_before_cleanup": provider_loop.is_running(),
        "closed_before_cleanup": provider_loop.is_closed(),
        "thread_alive_before_cleanup": provider_thread.is_alive(),
    }
    try:
        if provider_loop.is_running():
            provider_loop.call_soon_threadsafe(provider_loop.stop)
        if provider_thread.ident is not None:
            provider_thread.join(timeout=5)
        if (
            not provider_thread.is_alive()
            and not provider_loop.is_closed()
        ):
            provider_loop.close()
    finally:
        state["thread_stopped"] = not provider_thread.is_alive()
        state["closed_after_cleanup"] = provider_loop.is_closed()
        cleanup_marker.write_text(
            json.dumps(state),
            encoding="utf-8",
        )

atexit.register(cleanup)
provider_loop.call_soon(started.set)
provider_thread.start()
if not started.wait(timeout=5):
    raise RuntimeError("provider event loop did not start")

async def identify_background_thread():
    return threading.get_ident()

async def call_api(prompt, options, context):
    worker_loop = asyncio.get_running_loop()
    probe = asyncio.run_coroutine_threadsafe(
        identify_background_thread(),
        provider_loop,
    )
    background_thread_id = await asyncio.wait_for(
        asyncio.wrap_future(probe),
        timeout=5,
    )
    return {
        "output": prompt,
        "uses_provider_loop": worker_loop is provider_loop,
        "background_thread_ok": (
            background_thread_id == provider_thread.ident
        ),
        "background_running": provider_loop.is_running(),
    }
""".replace("__CLEANUP_MARKER__", repr(str(marker)))

            results = self.run_worker(
                directory,
                source,
                ["first", "second"],
            )
            cleanup_state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {
                        "output": prompt,
                        "uses_provider_loop": False,
                        "background_thread_ok": True,
                        "background_running": True,
                    },
                }
                for prompt in ("first", "second")
            ],
        )
        self.assertEqual(
            cleanup_state,
            {
                "running_before_cleanup": True,
                "closed_before_cleanup": False,
                "thread_alive_before_cleanup": True,
                "thread_stopped": True,
                "closed_after_cleanup": True,
            },
        )

    def test_recovers_after_a_sync_embedding_handler_closes_the_loop(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
import os

initialization_loop = asyncio.new_event_loop()
asyncio.set_event_loop(initialization_loop)
last_loop = initialization_loop
closed_loops = []
call_number = 0

def record_call():
    global call_number
    call_number += 1
    return {
        "pid": os.getpid(),
        "call_number": call_number,
    }

def call_embedding_api(prompt, options):
    current_loop = last_loop
    current_loop.close()
    closed_loops.append(current_loop)
    return {
        **record_call(),
        "embedding": [1.0],
        "closed_loop_id": id(current_loop),
    }

async def call_api(prompt, options, context):
    global last_loop
    current_loop = asyncio.get_running_loop()
    last_loop = current_loop
    await asyncio.sleep(0)
    return {
        **record_call(),
        "output": prompt,
        "loop_id": id(current_loop),
        "old_loops_closed": all(
            loop.is_closed() for loop in closed_loops
        ),
    }
""",
                calls=[
                    ("call_embedding_api", ["close-first", {}]),
                    ("call_api", ["after-first-close", {}, {}]),
                    ("call_embedding_api", ["close-second", {}]),
                    ("call_api", ["after-second-close", {}, {}]),
                    ("call_api", ["reuse", {}, {}]),
                ],
            )

        self.assertEqual(
            [result["type"] for result in results],
            ["result"] * 5,
            results,
        )
        data = [result["data"] for result in results]
        self.assertEqual(
            [item["call_number"] for item in data],
            [1, 2, 3, 4, 5],
        )
        self.assertEqual(len({item["pid"] for item in data}), 1)
        self.assertNotEqual(data[0]["pid"], os.getpid())
        self.assertEqual(data[0]["embedding"], [1.0])
        self.assertEqual(data[2]["embedding"], [1.0])

        for index, prompt in (
            (1, "after-first-close"),
            (3, "after-second-close"),
            (4, "reuse"),
        ):
            self.assertEqual(data[index]["output"], prompt)
            self.assertIs(data[index]["old_loops_closed"], True)

        self.assertNotEqual(data[0]["closed_loop_id"], data[1]["loop_id"])
        self.assertEqual(data[2]["closed_loop_id"], data[1]["loop_id"])
        self.assertNotEqual(data[2]["closed_loop_id"], data[3]["loop_id"])
        self.assertEqual(data[3]["loop_id"], data[4]["loop_id"])

    def test_preserves_provider_loop_and_generators_until_exit_hooks(self) -> None:
        for declaration in ("def", "async def"):
            with self.subTest(declaration=declaration):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "provider-exit.json"
                    source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)

async def values():
    yield "imported"
    yield "flushed"

stream = values()
assert loop.run_until_complete(stream.__anext__()) == "imported"

def cleanup():
    state = {}
    try:
        state["registered"] = asyncio.get_event_loop() is loop
        state["open_before_cleanup"] = not loop.is_closed()
        state["value"] = loop.run_until_complete(stream.__anext__())
        loop.run_until_complete(stream.aclose())
    finally:
        if not loop.is_closed():
            loop.close()
        state["closed_after_cleanup"] = loop.is_closed()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)

__DEF__ call_api(prompt, options, context):
    __CALL__
    return {"output": prompt}
"""
                    source = source.replace("__MARKER__", repr(str(marker)))
                    source = source.replace("__DEF__", declaration)
                    source = source.replace(
                        "__CALL__",
                        "asyncio.run(asyncio.sleep(0))"
                        if declaration == "def"
                        else "await asyncio.sleep(0)",
                    )
                    results = self.run_worker(directory, source, ["first", "second"])
                    state = json.loads(marker.read_text(encoding="utf-8"))

                self.assertEqual(
                    results,
                    [
                        {"type": "result", "data": {"output": prompt}}
                        for prompt in ("first", "second")
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "registered": True,
                        "open_before_cleanup": True,
                        "value": "flushed",
                        "closed_after_cleanup": True,
                    },
                )

    def test_registers_the_loop_after_a_synchronous_asyncio_runner(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
import sys

if sys.platform != "win32" and hasattr(asyncio, "SafeChildWatcher"):
    asyncio.get_event_loop_policy().set_child_watcher(asyncio.SafeChildWatcher())

async def embedding():
    await asyncio.sleep(0)
    return [1.0]

def call_embedding_api(prompt, options):
    return {"embedding": asyncio.run(embedding())}

async def call_api(prompt, options, context):
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", "print('subprocess result')", stdout=asyncio.subprocess.PIPE
    )
    stdout, _ = await process.communicate()
    return {"output": stdout.decode().strip()}
""",
                calls=[
                    ("call_embedding_api", ["first embedding", {}]),
                    ("call_api", ["first completion", {}, {}]),
                    ("call_embedding_api", ["second embedding", {}]),
                    ("call_api", ["second completion", {}, {}]),
                ],
            )
        self.assertEqual(
            results,
            [
                {"type": "result", "data": {"embedding": [1.0]}},
                {"type": "result", "data": {"output": "subprocess result"}},
            ]
            * 2,
        )

    def test_owned_loop_cleanup_can_finish_work_in_the_default_executor(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "executor-cleanup.txt"
            source = """
import asyncio
from pathlib import Path

task = None

def flush():
    Path(__MARKER__).write_text("flushed", encoding="utf-8")

async def background():
    try:
        await asyncio.Future()
    finally:
        await asyncio.get_running_loop().run_in_executor(None, flush)

async def call_api(prompt, options, context):
    global task
    if task is None:
        task = asyncio.create_task(background())
        await asyncio.sleep(0)
    return {"output": "running" if not task.done() else "finished"}
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first", "second"])
            self.assertEqual(marker.read_text(encoding="utf-8"), "flushed")
        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "running"}}] * 2,
        )

    def test_borrowed_loop_drains_request_tasks_and_preserves_provider_work(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "borrowed-cleanup.json"
            source = """
import asyncio
import atexit
import contextvars
import json
import sys
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
factory_calls = []

def provider_factory(task_loop, coroutine, **kwargs):
    factory_calls.append(getattr(coroutine, "__qualname__", type(coroutine).__qualname__))
    return asyncio.Task(coroutine, loop=task_loop, **kwargs)

loop.set_task_factory(provider_factory)
provider_ready = loop.create_future()
provider_child = None
provider_cancelled = []
request_task = None
request_child = None
request_cancelled = []
executor_release = threading.Event()
observed_context = None
probe = contextvars.ContextVar("provider_probe", default="request")

async def provider_child_work():
    try:
        await asyncio.Future()
    finally:
        provider_cancelled.append("child")

async def provider_work():
    global provider_child
    try:
        await provider_ready
        provider_child = asyncio.create_task(provider_child_work())
        await asyncio.Future()
    finally:
        provider_cancelled.append("parent")

provider_task = loop.create_task(provider_work())
loop.run_until_complete(asyncio.sleep(0))

async def values():
    yield "imported"
    yield "flushed"

stream = values()
assert loop.run_until_complete(stream.__anext__()) == "imported"

async def request_child_work():
    try:
        await asyncio.Future()
    finally:
        request_cancelled.append("child")

async def background():
    global request_child, observed_context
    observed_context = probe.get()
    try:
        await loop.run_in_executor(None, executor_release.wait)
    finally:
        executor_release.set()
        request_cancelled.append("parent")
        request_child = asyncio.create_task(request_child_work())
        await asyncio.sleep(0)

async def call_api(prompt, options, context):
    global request_task
    if request_task is None:
        provider_ready.set_result(None)
        if sys.version_info >= (3, 11):
            task_context = contextvars.Context()
            task_context.run(probe.set, "explicit")
            request_task = loop.create_task(background(), context=task_context)
        else:
            request_task = loop.create_task(background())
        await asyncio.sleep(0)
        await asyncio.sleep(0)
    return {
        "output": prompt,
        "request_pending": not request_task.done(),
        "provider_child_pending": (
            provider_child is not None and not provider_child.done()
        ),
    }

def cleanup():
    state = {
        "registered": asyncio.get_event_loop() is loop,
        "open": not loop.is_closed(),
        "request_done": request_task.done(),
        "request_cancelled": request_cancelled,
        "executor_released": executor_release.is_set(),
        "provider_pending": not provider_task.done(),
        "provider_child_pending": (
            provider_child is not None and not provider_child.done()
        ),
        "provider_cancelled": list(provider_cancelled),
        "factory_preserved": loop.get_task_factory() is provider_factory,
        "factory_saw_background": "background" in factory_calls,
        "factory_saw_request_child": "request_child_work" in factory_calls,
        "context": observed_context,
    }
    try:
        state["generator_value"] = loop.run_until_complete(stream.__anext__())
        loop.run_until_complete(stream.aclose())
    finally:
        provider_task.cancel()
        provider_child.cancel()
        loop.run_until_complete(
            asyncio.gather(provider_task, provider_child, return_exceptions=True)
        )
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first", "second"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {
                        "output": prompt,
                        "request_pending": True,
                        "provider_child_pending": True,
                    },
                }
                for prompt in ("first", "second")
            ],
        )
        self.assertEqual(
            state,
            {
                "registered": True,
                "open": True,
                "request_done": True,
                "request_cancelled": ["parent", "child"],
                "executor_released": True,
                "provider_pending": True,
                "provider_child_pending": True,
                "provider_cancelled": [],
                "factory_preserved": True,
                "factory_saw_background": True,
                "factory_saw_request_child": True,
                "context": "explicit" if sys.version_info >= (3, 11) else "request",
                "generator_value": "flushed",
            },
        )

    def test_drains_directly_constructed_request_tasks(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "direct-task-cleanup.json"
            source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_ready = loop.create_future()
provider_child = None
provider_cancelled = []
request_task = None
request_started = loop.create_future()
request_cancelled = []
release = threading.Event()

async def provider_child_work():
    try:
        await asyncio.Future()
    finally:
        provider_cancelled.append("child")

async def provider_work():
    global provider_child
    try:
        await provider_ready
        provider_child = asyncio.Task(provider_child_work())
        await asyncio.Future()
    finally:
        provider_cancelled.append("parent")

provider_task = asyncio.Task(provider_work(), loop=loop)
loop.run_until_complete(asyncio.sleep(0))

async def background():
    try:
        work = loop.run_in_executor(None, release.wait)
        request_started.set_result(None)
        await work
    finally:
        release.set()
        await asyncio.sleep(0)
        request_cancelled.append("request")

async def call_api(prompt, options, context):
    global request_task
    if request_task is None:
        provider_ready.set_result(None)
        request_task = asyncio.Task(background())
        await request_started
        await asyncio.sleep(0)
    return {"output": prompt, "request_pending": not request_task.done()}

def cleanup():
    state = {
        "request_done": request_task.done(),
        "request_cancelled": list(request_cancelled),
        "executor_released": release.is_set(),
        "provider_pending": not provider_task.done(),
        "provider_child_pending": provider_child is not None and not provider_child.done(),
        "provider_cancelled": list(provider_cancelled),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_task.cancel()
        provider_child.cancel()
        loop.run_until_complete(
            asyncio.gather(provider_task, provider_child, return_exceptions=True)
        )
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first", "second"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"output": prompt, "request_pending": True},
                }
                for prompt in ("first", "second")
            ],
        )
        self.assertEqual(
            state,
            {
                "request_done": True,
                "request_cancelled": ["request"],
                "executor_released": True,
                "provider_pending": True,
                "provider_child_pending": True,
                "provider_cancelled": [],
                "loop_open": True,
            },
        )

    def test_drains_unawaited_request_executor_futures(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "executor-jobs.json"
            source = """
import asyncio
import atexit
import contextvars
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.copy_context()
clock = loop.time
clock_offset = 0
loop.time = lambda: clock() + clock_offset
started = threading.Event()
release = threading.Event()
callback_done = threading.Event()
request_future = None
provider_future = None
shutdown_calls = []
native_shutdown = loop.shutdown_default_executor

async def provider_shutdown():
    shutdown_calls.append("shutdown")
    await native_shutdown()

loop.shutdown_default_executor = provider_shutdown

def request_job():
    started.set()
    release.wait()
    loop.call_soon_threadsafe(callback_done.set)
    callback_done.wait()
    return "request executor finished"

def provider_job_after_request(future):
    global provider_future
    provider_future = loop.run_in_executor(None, lambda: "provider executor usable")

async def call_api(prompt, options, context):
    global request_future
    request_future = loop.run_in_executor(executor=None, func=request_job)
    request_future.add_done_callback(
        provider_job_after_request, context=provider_context
    )
    loop.call_later(100, release.set)
    while not started.is_set():
        await asyncio.sleep(0)
    return {"output": "executor submitted"}

def call_embedding_api(prompt, options, context):
    global clock_offset
    clock_offset = 1000
    return {"embedding": [1.0]}

@atexit.register
def finish():
    state = {
        "request_done": request_future.done(),
        "request_cancelled": request_future.cancelled(),
        "callback_completed": callback_done.is_set(),
        "shutdown_calls": list(shutdown_calls),
        "loop_open": not loop.is_closed(),
        "method_restored": "run_in_executor" not in vars(loop),
    }
    try:
        state["request_result"] = request_future.result()
        state["provider_result"] = loop.run_until_complete(provider_future)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                calls=[
                    ("call_api", ["first", {}, {}]),
                    ("call_embedding_api", ["second", {}, {}]),
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {"type": "result", "data": {"output": "executor submitted"}},
                {"type": "result", "data": {"embedding": [1.0]}},
            ],
        )
        self.assertEqual(
            state,
            {
                "request_done": True,
                "request_cancelled": False,
                "callback_completed": True,
                "shutdown_calls": [],
                "loop_open": True,
                "method_restored": True,
                "request_result": "request executor finished",
                "provider_result": "provider executor usable",
            },
        )

    def test_preserves_request_generator_ownership_through_later_gc(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for already_started in (False, True):
            for eager in eager_modes:
                with self.subTest(already_started=already_started, eager=eager):
                    with tempfile.TemporaryDirectory() as temp:
                        directory = Path(temp)
                        marker = directory / "collected-generators.json"
                        source = (
                            """
import asyncio
import atexit
import contextvars
import gc
import json
import sys
import weakref
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)
provider_context = contextvars.copy_context()
provider_release = loop.create_future()
clock = loop.time
clock_offset = 0
loop.time = lambda: clock() + clock_offset
gc.disable()
events = []
references = []
finalizer_calls = []
request_child = None

async def child_work():
    try:
        await asyncio.Future()
    finally:
        events.append("request child cancelled")

async def values(cycle, owner):
    global request_child
    try:
        yield owner
    finally:
        events.append(owner + " started")
        if owner == "provider":
            await provider_release
        else:
            request_child = asyncio.create_task(child_work())
            if __STARTED__:
                ready = loop.create_future()
                loop.call_later(100, ready.set_result, None)
                await ready
            else:
                await asyncio.sleep(0)
        events.append(owner + " flushed")

def start_provider_generator():
    cycle = []
    generator = values(cycle, "provider")
    cycle.append(generator)
    references.append(weakref.ref(generator))
    iterator = generator.__anext__()
    try:
        iterator.send(None)
    except StopIteration as done:
        assert done.value == "provider"

async def call_api(prompt, options, context):
    previous = sys.get_asyncgen_hooks()

    def provider_firstiter(generator):
        if previous.firstiter is not None:
            previous.firstiter(generator)

    def provider_finalizer(generator):
        finalizer_calls.append(generator.ag_frame.f_locals["owner"])
        if previous.finalizer is not None:
            previous.finalizer(generator)

    sys.set_asyncgen_hooks(
        firstiter=provider_firstiter, finalizer=provider_finalizer
    )
    cycle = []
    generator = values(cycle, "request")
    cycle.append(generator)
    references.append(weakref.ref(generator))
    assert await generator.__anext__() == "request"
    provider_started = loop.create_future()

    def start_provider():
        provider_context.run(start_provider_generator)
        provider_started.set_result(None)

    loop.call_soon(start_provider)
    await provider_started
    return {"output": "cyclic generators prepared"}

def call_embedding_api(prompt, options, context):
    global clock_offset
    gc.collect()
    if __STARTED__:
        loop.run_until_complete(asyncio.sleep(0))
        assert "request started" in events
        assert "request flushed" not in events
        clock_offset = 1000
    return {"embedding": [1.0], "collected": all(ref() is None for ref in references)}

@atexit.register
def finish():
    state = {
        "events_before_exit": sorted(events),
        "request_child_done": request_child is not None and request_child.done(),
        "provider_gate_cancelled": provider_release.cancelled(),
        "finalizer_calls": sorted(finalizer_calls),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_release.set_result(None)
        loop.run_until_complete(asyncio.sleep(0))
        state["events_after_exit"] = sorted(events)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
                            .replace("__EAGER__", repr(eager))
                            .replace("__STARTED__", repr(already_started))
                        )
                        results = self.run_worker(
                            directory,
                            source,
                            calls=[
                                ("call_api", ["first", {}, {}]),
                                ("call_embedding_api", ["second", {}, {}]),
                            ],
                        )
                        state = json.loads(marker.read_text(encoding="utf-8"))

                    self.assertEqual(
                        results,
                        [
                            {
                                "type": "result",
                                "data": {"output": "cyclic generators prepared"},
                            },
                            {
                                "type": "result",
                                "data": {"embedding": [1.0], "collected": True},
                            },
                        ],
                    )
                    before = [
                        "provider started",
                        "request child cancelled",
                        "request flushed",
                        "request started",
                    ]
                    self.assertEqual(
                        state,
                        {
                            "events_before_exit": before,
                            "request_child_done": True,
                            "provider_gate_cancelled": False,
                            "finalizer_calls": ["provider", "request"],
                            "loop_open": True,
                            "events_after_exit": sorted(before + ["provider flushed"]),
                        },
                    )

    def test_cancels_request_tasks_before_awaiting_dropped_generator_cleanup(
        self,
    ) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                marker = directory / "generator-task-order.json"
                source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)
released = asyncio.Event()
started = asyncio.Event()
events = []
request_child = None

async def provider_work():
    await asyncio.Future()

provider_task = loop.create_task(provider_work())
loop.run_until_complete(asyncio.sleep(0))

async def background():
    try:
        started.set()
        await asyncio.Future()
    finally:
        events.append("task released")
        released.set()

async def values():
    try:
        yield "ready"
    finally:
        await released.wait()
        events.append("generator finished")

async def call_api(prompt, options, context):
    global request_child
    request_child = asyncio.create_task(background())
    await started.wait()
    generator = values()
    assert await generator.__anext__() == "ready"
    del generator
    await asyncio.sleep(0)
    return {"output": prompt}

@atexit.register
def finish():
    state = {
        "events": list(events),
        "request_done": request_child.done(),
        "provider_pending": not provider_task.done(),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_task.cancel()
        loop.run_until_complete(asyncio.gather(provider_task, return_exceptions=True))
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker))).replace("__EAGER__", repr(eager))
                results = self.run_worker(directory, source, ["first"])
                state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results, [{"type": "result", "data": {"output": "first"}}]
                )
                self.assertEqual(
                    state,
                    {
                        "events": ["task released", "generator finished"],
                        "request_done": True,
                        "provider_pending": True,
                        "loop_open": True,
                    },
                )

    def test_preserves_provider_tasks_sharing_an_explicit_request_context(
        self,
    ) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                marker = directory / "shared-task-context.json"
                source = """
import asyncio
import atexit
import contextvars
import json
import sys
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
shared = contextvars.Context()
wake_provider = loop.create_future()
provider_awake = loop.create_future()
request_task = None
provider_child = None
cancelled = []

def create_shared(coroutine):
    if sys.version_info >= (3, 11):
        return loop.create_task(coroutine, context=shared)
    return shared.run(loop.create_task, coroutine)

async def wait_forever(owner):
    try:
        await asyncio.Future()
    finally:
        cancelled.append(owner)

async def provider_work():
    global provider_child
    try:
        await wake_provider
        provider_child = asyncio.create_task(wait_forever("provider child"))
        provider_awake.set_result(None)
        await asyncio.Future()
    finally:
        cancelled.append("provider")

provider_task = create_shared(provider_work())
loop.run_until_complete(asyncio.sleep(0))
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)

async def request_work():
    try:
        wake_provider.set_result(None)
        await asyncio.Future()
    finally:
        cancelled.append("request")

async def call_api(prompt, options, context):
    global request_task
    request_task = create_shared(request_work())
    await provider_awake
    await asyncio.sleep(0)
    return {"output": prompt}

@atexit.register
def finish():
    state = {
        "provider_pending": not provider_task.done(),
        "provider_child_pending": provider_child is not None and not provider_child.done(),
        "request_done": request_task.done(),
        "cancelled": list(cancelled),
        "context_keys": sorted(variable.name for variable in shared),
        "methods_restored": not (
            set(vars(loop)) & {"create_task", "call_soon", "call_at", "call_soon_threadsafe"}
        ),
    }
    try:
        provider_task.cancel()
        provider_child.cancel()
        loop.run_until_complete(
            asyncio.gather(provider_task, provider_child, return_exceptions=True)
        )
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker))).replace("__EAGER__", repr(eager))
                results = self.run_worker(directory, source, ["first"])
                state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results, [{"type": "result", "data": {"output": "first"}}]
                )
                self.assertEqual(
                    state,
                    {
                        "provider_pending": True,
                        "provider_child_pending": True,
                        "request_done": True,
                        "cancelled": ["request"],
                        "context_keys": [],
                        "methods_restored": True,
                    },
                )

    def test_preserves_direct_provider_tasks_sharing_request_contexts(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        direct_modes = (False, True) if sys.version_info >= (3, 12) else (False,)
        for direct_eager in direct_modes:
            for created_during_request in (False, True):
                for eager in eager_modes:
                    with self.subTest(
                        created_during_request=created_during_request,
                        eager=eager,
                        direct_eager=direct_eager,
                    ):
                        with tempfile.TemporaryDirectory() as temp:
                            directory = Path(temp)
                            marker = directory / "shared-task-context.json"
                            source = (
                                """
import asyncio
import atexit
import contextvars
import json
import sys
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)
shared = contextvars.Context()
probe = contextvars.ContextVar("provider_probe", default="unchanged")
provider_started = loop.create_future()
provider_release = loop.create_future()
child_started = loop.create_future()
provider_task = None
provider_child_task = None
request_task = None
events = []
observed_context = []

async def provider_child():
    try:
        child_started.set_result(None)
        await asyncio.Future()
    finally:
        events.append("provider child cancelled")

async def provider_work():
    global provider_child_task
    try:
        provider_started.set_result(None)
        await provider_release
        observed_context.append(probe.get())
        provider_child_task = asyncio.create_task(provider_child())
        await asyncio.Future()
    finally:
        events.append("provider cancelled")

def create_in_shared(coroutine):
    if sys.version_info >= (3, 11):
        return loop.create_task(coroutine, context=shared)
    return shared.run(loop.create_task, coroutine)

def start_provider():
    global provider_task
    kwargs = {"loop": loop}
    if sys.version_info >= (3, 12):
        kwargs["eager_start"] = __DIRECT_EAGER__
    if sys.version_info >= (3, 11):
        provider_task = asyncio.Task(provider_work(), context=shared, **kwargs)
    else:
        provider_task = shared.run(asyncio.Task, provider_work(), **kwargs)

if __LATE__:
    # The callback was registered by the provider before borrowing. Its Task is
    # first observed during the request, still in its provider execution context.
    loop.call_soon(start_provider, context=contextvars.Context())
else:
    start_provider()
    loop.run_until_complete(asyncio.sleep(0))

async def request_work():
    try:
        probe.set("changed")
        provider_release.set_result(None)
        await asyncio.Future()
    finally:
        events.append("request cancelled")

async def call_api(prompt, options, context):
    global request_task
    await provider_started
    request_task = create_in_shared(request_work())
    await child_started
    return {"output": "shared context used"}

@atexit.register
def finish():
    state = {
        "events_before_exit": list(events),
        "request_done": request_task.done(),
        "provider_pending": not provider_task.done(),
        "provider_child_pending": not provider_child_task.done(),
        "observed_context": observed_context,
        "context_keys": sorted(variable.name for variable in shared),
        "context_value": shared.get(probe),
        "methods_restored": all(
            name not in vars(loop)
            for name in ("create_task", "call_soon", "run_in_executor")
        ),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_task.cancel()
        provider_child_task.cancel()
        loop.run_until_complete(asyncio.gather(
            provider_task, provider_child_task, return_exceptions=True
        ))
        state["events_after_exit"] = sorted(events)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
                                .replace("__EAGER__", repr(eager))
                                .replace("__LATE__", repr(created_during_request))
                                .replace("__DIRECT_EAGER__", repr(direct_eager))
                            )
                            results = self.run_worker(directory, source, ["first"])
                            state = json.loads(marker.read_text(encoding="utf-8"))

                        self.assertEqual(
                            results,
                            [
                                {
                                    "type": "result",
                                    "data": {"output": "shared context used"},
                                }
                            ],
                        )
                        shares_context = sys.version_info >= (3, 11)
                        self.assertEqual(
                            state,
                            {
                                "events_before_exit": ["request cancelled"],
                                "request_done": True,
                                "provider_pending": True,
                                "provider_child_pending": True,
                                "observed_context": [
                                    "changed" if shares_context else "unchanged"
                                ],
                                "context_keys": ["provider_probe"]
                                if shares_context
                                else [],
                                "context_value": "changed" if shares_context else None,
                                "methods_restored": True,
                                "loop_open": True,
                                "events_after_exit": [
                                    "provider cancelled",
                                    "provider child cancelled",
                                    "request cancelled",
                                ],
                            },
                        )

    def test_cancels_request_timers_bound_to_provider_tasks(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                source = """
import asyncio
import atexit
import contextvars
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
clock = loop.time
clock_offset = 0
loop.time = lambda: clock() + clock_offset
provider_context = contextvars.Context()
events = []
request_handles = []
provider_handles = []

async def background(label):
    try:
        await loop.create_future()
    finally:
        events.append(label)

tasks = {
    label: loop.create_task(background(label), name=label)
    for label in (
        "request cancel", "request rename", "import control",
        "context control", "future control",
    )
}
loop.run_until_complete(asyncio.sleep(0))
provider_handles.append(
    loop.call_later(100, tasks["import control"].set_name, "import renamed")
)
provider_ready = loop.create_future()
provider_ready.add_done_callback(tasks["future control"].cancel, context=provider_context)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)

async def call_api(prompt, options, context):
    request_handles.append(loop.call_later(100, tasks["request cancel"].cancel))
    request_handles.append(
        loop.call_at(
            loop.time() + 100, tasks["request rename"].set_name, "request renamed",
            context=contextvars.copy_context(),
        )
    )
    provider_handles.append(
        loop.call_later(
            100, tasks["context control"].set_name, "context renamed",
            context=provider_context,
        )
    )
    provider_ready.set_result(None)
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    return {"output": prompt}

@atexit.register
def finish():
    global clock_offset
    before = list(events)
    clock_offset = 1000
    loop.run_until_complete(asyncio.sleep(0))
    state = {
        "before": before,
        "after": list(events),
        "request_target_pending": not tasks["request cancel"].done(),
        "request_target_name": tasks["request rename"].get_name(),
        "import_name": tasks["import control"].get_name(),
        "provider_context_name": tasks["context control"].get_name(),
        "registered_callback_ran": tasks["future control"].cancelled(),
        "request_timers_cancelled": [handle.cancelled() for handle in request_handles],
        "provider_timers_cancelled": [handle.cancelled() for handle in provider_handles],
        "loop_open": not loop.is_closed(),
    }
    try:
        for task in tasks.values():
            task.cancel()
        loop.run_until_complete(asyncio.gather(*tasks.values(), return_exceptions=True))
    finally:
        loop.close()
        Path(__file__).with_name("exit.json").write_text(json.dumps(state))
""".replace("__EAGER__", repr(eager))
                results = self.run_worker(directory, source, ["first"])
                self.assertEqual(
                    results, [{"type": "result", "data": {"output": "first"}}]
                )
                state = json.loads((directory / "exit.json").read_text())
                self.assertEqual(
                    state,
                    {
                        "before": ["future control"],
                        "after": ["future control"],
                        "request_target_pending": True,
                        "request_target_name": "request rename",
                        "import_name": "import renamed",
                        "provider_context_name": "context renamed",
                        "registered_callback_ran": True,
                        "request_timers_cancelled": [True, True],
                        "provider_timers_cancelled": [False, False],
                        "loop_open": True,
                    },
                )

    def test_task_bound_callbacks_keep_their_scheduling_context(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                source = """
import asyncio
import atexit
import contextvars
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.Context()
wake_provider = loop.create_future()
provider_awake = loop.create_future()
registered_callback = loop.create_future()
children = {}
events = []

async def background(label):
    try:
        await loop.create_future()
    finally:
        finished = loop.create_future()
        loop.call_soon(finished.set_result, None)
        await finished
        events.append(label)

class ProviderTask(asyncio.Task):
    def spawn_child(self, label):
        if isinstance(label, asyncio.Future):
            label = label.result()
        children[label] = loop.create_task(background(label))

async def provider_work():
    await wake_provider
    children["provider wakeup"] = loop.create_task(background("provider wakeup"))
    provider_awake.set_result(None)
    await loop.create_future()

provider_task = ProviderTask(provider_work(), loop=loop)
registered_callback.add_done_callback(
    provider_task.spawn_child, context=provider_context
)
loop.run_until_complete(asyncio.sleep(0))
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)

async def call_api(prompt, options, context):
    children["direct request"] = asyncio.Task(background("direct request"), loop=loop)
    loop.call_soon(provider_task.spawn_child, "request callback")
    loop.call_soon(
        provider_task.spawn_child, "provider callback", context=provider_context
    )
    registered_callback.set_result("registered callback")
    wake_provider.set_result(None)
    await provider_awake
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    return {"output": prompt}

@atexit.register
def finish():
    state = {
        "events": sorted(events),
        "provider_pending": not provider_task.done(),
        "done": {label: task.done() for label, task in children.items()},
        "loop_open": not loop.is_closed(),
    }
    try:
        pending = [provider_task, *children.values()]
        for task in pending:
            if not task.done():
                task.cancel()
        loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
    finally:
        loop.close()
        Path(__file__).with_name("exit.json").write_text(json.dumps(state))
""".replace("__EAGER__", repr(eager))
                results = self.run_worker(directory, source, ["first"])
                self.assertEqual(
                    results, [{"type": "result", "data": {"output": "first"}}]
                )
                state = json.loads((directory / "exit.json").read_text())
                self.assertEqual(
                    state,
                    {
                        "events": ["direct request", "request callback"],
                        "provider_pending": True,
                        "done": {
                            "direct request": True,
                            "request callback": True,
                            "provider callback": False,
                            "registered callback": False,
                            "provider wakeup": False,
                        },
                        "loop_open": True,
                    },
                )

    def test_drains_native_provider_generator_finalizers(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            for already_started in (False, True):
                for read_only in (False, True):
                    with self.subTest(
                        eager=eager,
                        already_started=already_started,
                        read_only=read_only,
                    ):
                        self.assert_provider_generator_finalizer(
                            "native", eager, already_started, read_only
                        )

    def test_preserves_user_scheduled_generator_close_cancellation(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for operation in ("aclose", "athrow"):
            for eager in eager_modes:
                with self.subTest(operation=operation, eager=eager):
                    self.assert_provider_generator_finalizer(
                        operation, eager, True, False
                    )

    def test_threadsafe_callbacks_preserve_audit_hook_restrictions(self) -> None:
        for create_task in (False, True):
            with self.subTest(create_task=create_task):
                with tempfile.TemporaryDirectory() as temp:
                    source = """
import asyncio
import sys

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
denied = []

def audit(event, args):
    if event == "sys._getframe":
        denied.append(event)
        raise RuntimeError("provider forbids frame inspection")

async def call_api(prompt, options, context):
    done = loop.create_future()
    async def complete():
        done.set_result("callback completed")
    sys.addaudithook(audit)
    if __CREATE_TASK__:
        loop.call_soon_threadsafe(loop.create_task, complete())
    else:
        loop.call_soon_threadsafe(done.set_result, "callback completed")
    result = await done
    if not __CREATE_TASK__:
        assert not denied
    return {"output": result}
""".replace("__CREATE_TASK__", repr(create_task))
                    results = self.run_worker(Path(temp), source, ["first"])
                self.assertEqual(
                    results,
                    [
                        {
                            "type": "result",
                            "data": {"output": "callback completed"},
                        }
                    ],
                )

    def assert_provider_generator_finalizer(
        self, operation: str, eager: bool, already_started: bool, read_only: bool
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "provider-generator-finalizer.json"
            source = (
                """
import asyncio
import atexit
import json
from pathlib import Path

class ReadOnlyLoop(asyncio.SelectorEventLoop):
    @property
    def create_task(self):
        return super().create_task

loop = ReadOnlyLoop() if __READ_ONLY__ else asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)
release = loop.create_future()
started = asyncio.Event()
events = []

async def provider_work():
    try:
        await asyncio.Future()
    finally:
        events.append("provider task cancelled")

provider_task = loop.create_task(provider_work())

async def values():
    try:
        yield "ready"
    finally:
        started.set()
        try:
            await release
            await asyncio.sleep(0)
            events.append("provider generator flushed")
        except asyncio.CancelledError:
            events.append("provider generator cancelled")
            raise

stream = values()

async def prime():
    return await stream.__anext__()

# First iteration must occur while the provider's loop is running, so the
# generator caches its native finalizer before the worker borrows the loop.
assert loop.run_until_complete(prime()) == "ready"

async def request_values():
    try:
        yield "request"
    finally:
        for _ in range(8):
            await asyncio.sleep(0)
        events.append("request generator flushed")

async def call_api(prompt, options, context):
    global stream
    if __OPERATION__ == "native":
        stream = None
    elif __OPERATION__ == "aclose":
        loop.call_soon_threadsafe(loop.create_task, stream.aclose())
    else:
        loop.call_soon_threadsafe(loop.create_task, stream.athrow(RuntimeError("close")))
    if __STARTED__:
        await started.wait()
    if __OPERATION__ == "native":
        # This independent request finalizer exposes the shutdown-order regression:
        # it must not turn the provider's native close task into cancellable work.
        request_stream = request_values()
        assert await request_stream.__anext__() == "request"
        del request_stream
    return {"output": "returned"}

def call_embedding_api(prompt, options):
    release.set_result(None)
    return {"embedding": [1.0]}

@atexit.register
def finish():
    state = {
        "events_before_exit": list(events),
        "provider_task_pending": not provider_task.done(),
        "loop_open": not loop.is_closed(),
        "methods_restored": not (
            set(vars(loop)) & {"create_task", "call_soon", "call_at", "call_soon_threadsafe"}
        ),
    }
    try:
        provider_task.cancel()
        loop.run_until_complete(asyncio.gather(provider_task, return_exceptions=True))
        state["events_after_exit"] = list(events)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
                .replace("__READ_ONLY__", repr(read_only))
                .replace("__EAGER__", repr(eager))
                .replace("__OPERATION__", repr(operation))
                .replace("__STARTED__", repr(already_started))
            )
            results = self.run_worker(
                directory,
                source,
                calls=[
                    ("call_api", ["first", {}, {}]),
                    ("call_embedding_api", ["release", {}]),
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {"type": "result", "data": {"output": "returned"}},
                {"type": "result", "data": {"embedding": [1.0]}},
            ],
        )
        before = (
            ["provider generator flushed", "request generator flushed"]
            if operation == "native"
            else ["provider generator cancelled"]
        )
        self.assertEqual(
            state,
            {
                "events_before_exit": before,
                "provider_task_pending": True,
                "loop_open": True,
                "methods_restored": True,
                "events_after_exit": before + ["provider task cancelled"],
            },
        )

    def test_cancels_request_timers_before_provider_exit_hooks(self) -> None:
        for eager in (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        ):
            with self.subTest(eager=eager), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                results = self.run_worker(
                    directory,
                    """
import asyncio
import atexit
import contextvars
import gc
import json
import os
import weakref
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if os.environ["USE_EAGER_FACTORY"] == "true":
    loop.set_task_factory(asyncio.eager_task_factory)
clock = loop.time
clock_offset = 0
loop.time = lambda: clock() + clock_offset
events = []
children = []
generators = []
request_handles = []
provider_exiting = False
request_chain_handle = None
chain_remaining = {"request": 256, "provider": 256}
provider_context = contextvars.Context()
provider_ready = loop.create_future()
payload_context = contextvars.ContextVar("payload")

async def child(label):
    events.append("child:" + label)
    await loop.create_future()

def request_callback(label):
    events.append("request:" + label)
    children.append(loop.create_task(child(label)))

def schedule_request(label, *, absolute=False, context=None):
    if absolute:
        handle = loop.call_at(
            loop.time() + 100, request_callback, label, context=context
        )
    else:
        handle = loop.call_later(100, request_callback, label, context=context)
    request_handles.append(handle)

def provider_callback(label):
    events.append("provider:" + label)

def queued_request_callback():
    global request_chain_handle
    if provider_exiting:
        request_callback("threadsafe")
    elif chain_remaining["request"]:
        chain_remaining["request"] -= 1
        request_chain_handle = loop.call_soon_threadsafe(queued_request_callback)

def queued_provider_callback():
    if provider_exiting:
        provider_callback("threadsafe")
    elif chain_remaining["provider"]:
        chain_remaining["provider"] -= 1
        loop.call_soon_threadsafe(queued_provider_callback, context=provider_context)

loop.call_soon_threadsafe(queued_provider_callback, context=provider_context)
loop.call_later(100, provider_callback, "import")
def provider_wakeup(future):
    loop.call_later(100, provider_callback, "future")
provider_ready.add_done_callback(provider_wakeup, context=provider_context)

class Payload:
    pass

async def release_transient_handles():
    references = []
    for cancel in (False, True):
        payload = Payload()
        token = payload_context.set(payload)
        context = contextvars.copy_context()
        done = loop.create_future()
        handle = loop.call_soon(done.set_result, None, context=context)
        references.extend((weakref.ref(handle), weakref.ref(context), weakref.ref(payload)))
        if cancel:
            handle.cancel()
        payload_context.reset(token)
        del handle, context, payload
        if not cancel:
            await done
        await asyncio.sleep(0)
        await asyncio.sleep(0)
    gc.collect()
    return all(reference() is None for reference in references)

async def background():
    try:
        await loop.create_future()
    finally:
        events.append("task cleanup")
        schedule_request("task finalizer", absolute=True)

async def values():
    try:
        yield "value"
    finally:
        events.append("generator cleanup")
        schedule_request("generator finalizer")

async def call_api(prompt, options, context):
    global request_chain_handle
    schedule_request("initial")
    schedule_request("explicit owned", absolute=True, context=contextvars.copy_context())
    loop.create_task(background())
    generator = values()
    generators.append(generator)
    await generator.__anext__()
    provider_ready.set_result(None)
    released = await release_transient_handles()
    request_chain_handle = loop.call_soon_threadsafe(queued_request_callback)
    return {"output": prompt, "transients_released": released}

@atexit.register
def finish():
    global clock_offset, provider_exiting
    before = list(events)
    # Make genuine TimerHandles due without a timing race or a long test sleep.
    clock_offset = 1000
    provider_exiting = True
    loop.run_until_complete(asyncio.sleep(0))
    observed = {
        "before": before,
        "after": list(events),
        "handles_cancelled": [handle.cancelled() for handle in request_handles],
        "request_chain_cancelled": request_chain_handle.cancelled(),
        "chains_were_pending": all(remaining > 0 for remaining in chain_remaining.values()),
        "pending_children": sum(not task.done() for task in children),
        "loop_open": not loop.is_closed(),
        "method_overrides": [
            name for name in ("create_task", "call_soon", "call_at", "call_soon_threadsafe")
            if name in loop.__dict__
        ],
    }
    Path(__file__).with_name("exit.json").write_text(json.dumps(observed))
    for task in children:
        task.cancel()
    if children:
        loop.run_until_complete(asyncio.gather(*children, return_exceptions=True))
    loop.run_until_complete(loop.shutdown_asyncgens())
    loop.close()
""",
                    ["first"],
                    extra_env={"USE_EAGER_FACTORY": str(eager).lower()},
                )
                exit_state = json.loads((directory / "exit.json").read_text())
                self.assertEqual(
                    results,
                    [
                        {
                            "type": "result",
                            "data": {"output": "first", "transients_released": True},
                        }
                    ],
                )
                self.assertEqual(
                    exit_state["before"], ["task cleanup", "generator cleanup"]
                )
                self.assertCountEqual(
                    exit_state["after"],
                    [
                        "task cleanup",
                        "generator cleanup",
                        "provider:import",
                        "provider:future",
                        "provider:threadsafe",
                    ],
                )
                self.assertEqual(exit_state["handles_cancelled"], [True] * 4)
                self.assertTrue(exit_state["request_chain_cancelled"])
                self.assertTrue(exit_state["chains_were_pending"])
                self.assertEqual(exit_state["pending_children"], 0)
                self.assertTrue(exit_state["loop_open"])
                self.assertEqual(exit_state["method_overrides"], [])

    def test_finalizers_can_await_previously_scheduled_request_callbacks(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for owner in ("task", "generator"):
            for eager in eager_modes:
                with self.subTest(owner=owner, eager=eager):
                    with tempfile.TemporaryDirectory() as temp:
                        directory = Path(temp)
                        results = self.run_worker(
                            directory,
                            """
import asyncio
import atexit
import json
import os
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if os.environ["USE_EAGER_FACTORY"] == "true":
    loop.set_task_factory(asyncio.eager_task_factory)
clock = loop.time
clock_offset = 0
loop.time = lambda: clock() + clock_offset
events = []
resolver = loop.create_future()
resolver_handle = None
leftover_handle = None
request_task = None
request_generator = None

loop.call_later(10000, events.append, "provider timer")

def resolve_finalizer():
    events.append("resolver")
    resolver.set_result(None)

async def finish_finalizer(owner):
    global clock_offset
    events.append(owner + " finalizer")
    # The resolver is not due during the request. Make it due only after
    # shutdown has entered the finalizer, without sleeping in the test.
    clock_offset = 1000
    await resolver
    events.append(owner + " resolved")

async def background():
    try:
        await loop.create_future()
    finally:
        await finish_finalizer("task")

async def values():
    try:
        yield "value"
    finally:
        await finish_finalizer("generator")

async def call_api(prompt, options, context):
    global resolver_handle, leftover_handle, request_task, request_generator
    resolver_handle = loop.call_later(100, resolve_finalizer)
    leftover_handle = loop.call_later(10000, events.append, "leftover request")
    if os.environ["FINALIZER_OWNER"] == "task":
        request_task = loop.create_task(background())
        await asyncio.sleep(0)
    else:
        request_generator = values()
        assert await request_generator.__anext__() == "value"
    return {"output": prompt, "resolver_pending": not resolver.done()}

@atexit.register
def finish():
    global clock_offset
    before = list(events)
    clock_offset = 20000
    loop.run_until_complete(asyncio.sleep(0))
    observed = {
        "before": before,
        "after": list(events),
        "resolver_cancelled": resolver_handle.cancelled(),
        "leftover_cancelled": leftover_handle.cancelled(),
        "task_done": request_task is None or request_task.done(),
        "generator_closed": request_generator is None or request_generator.ag_frame is None,
        "loop_open": not loop.is_closed(),
        "method_overrides": [
            name for name in ("create_task", "call_soon", "call_at", "call_soon_threadsafe")
            if name in loop.__dict__
        ],
    }
    Path(__file__).with_name("exit.json").write_text(json.dumps(observed))
    loop.close()
""",
                            ["first"],
                            extra_env={
                                "USE_EAGER_FACTORY": str(eager).lower(),
                                "FINALIZER_OWNER": owner,
                            },
                        )
                        exit_state = json.loads((directory / "exit.json").read_text())
                        self.assertEqual(
                            results,
                            [
                                {
                                    "type": "result",
                                    "data": {
                                        "output": "first",
                                        "resolver_pending": True,
                                    },
                                }
                            ],
                        )
                        completed = [
                            owner + " finalizer",
                            "resolver",
                            owner + " resolved",
                        ]
                        self.assertEqual(
                            exit_state,
                            {
                                "before": completed,
                                "after": completed + ["provider timer"],
                                "resolver_cancelled": False,
                                "leftover_cancelled": True,
                                "task_done": True,
                                "generator_closed": True,
                                "loop_open": True,
                                "method_overrides": [],
                            },
                        )

    def test_threadsafe_request_callbacks_serialize_registry_updates(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for iteration in ("items", "keys"):
            for eager in eager_modes:
                with self.subTest(iteration=iteration, eager=eager):
                    with tempfile.TemporaryDirectory() as temp:
                        directory = Path(temp)
                        results = self.run_worker(
                            directory,
                            """
import __main__ as worker
import asyncio
import atexit
import contextvars
import json
import os
import threading
import weakref
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if os.environ["USE_EAGER_FACTORY"] == "true":
    loop.set_task_factory(asyncio.eager_task_factory)
clock = loop.time
clock_offset = 0
loop.time = lambda: clock() + clock_offset
provider_context = contextvars.copy_context()
snapshot_started = threading.Event()
producer_started = threading.Event()
producer_done = threading.Event()
observed = {}
retained = []
provider_callbacks = []

class ControlledRegistry(weakref.WeakKeyDictionary):
    armed = False
    triggered = False

    def iterate(self, original, selected):
        for value in original:
            yield value
            if selected and self.armed and not self.triggered:
                self.triggered = True
                snapshot_started.set()
                # Suspend the real dictionary iterator while the executor thread
                # posts a callback. A locked writer resumes after this bound.
                observed["writer_finished_inside_snapshot"] = producer_done.wait(0.5)

    def items(self):
        return self.iterate(super().items(), os.environ["REGISTRY_ITERATION"] == "items")

    def __iter__(self):
        return self.iterate(super().__iter__(), os.environ["REGISTRY_ITERATION"] == "keys")

worker._request_callbacks = ControlledRegistry()
provider_timer = loop.call_later(10000, provider_callbacks.append, "provider timer")

class ReentrantArgument:
    def __del__(self):
        # Handle.cancel releases its arguments. Their finalizers must be able to
        # schedule/cancel another request callback without reentering a held lock.
        loop.call_soon_threadsafe(lambda: None).cancel()
        observed["cancel_reentered"] = True

def produce(post):
    observed["inherited_request_scope"] = worker._request_scope.get()
    producer_started.set()
    if not snapshot_started.wait(5):
        observed["producer_error"] = "snapshot barrier was never reached"
        producer_done.set()
        return
    try:
        post(lambda: None)
        post(provider_callbacks.append, "provider callback", context=provider_context)
        observed["threadsafe_post_returned"] = True
    except BaseException as error:
        observed["producer_error"] = repr(error)
    finally:
        producer_done.set()

async def background():
    try:
        await asyncio.Event().wait()
    finally:
        observed["task_finalized"] = True

async def values():
    try:
        yield "ready"
    finally:
        observed["generator_finalized"] = True

async def call_api(prompt, options, context):
    # Keep multiple real handles alive so the underlying iterator has another
    # entry after the controlled writer is released.
    retained.extend(loop.call_later(3600, lambda: None) for _ in range(3))
    retained.append(loop.call_later(3600, lambda value: None, ReentrantArgument()))
    retained.append(asyncio.create_task(background()))
    generator = values()
    retained.append(generator)
    assert await generator.__anext__() == "ready"
    retained.append(asyncio.create_task(asyncio.to_thread(produce, loop.call_soon_threadsafe)))
    while not producer_started.is_set():
        await asyncio.sleep(0)
    worker._request_callbacks.armed = True
    return {"output": prompt}

@atexit.register
def finish():
    global clock_offset
    # A failed worker must not leave this fixture's executor thread blocked.
    snapshot_started.set()
    observed["producer_finished"] = producer_done.wait(5)
    observed["snapshot_triggered"] = worker._request_callbacks.triggered
    observed["task_finalized_before_exit"] = observed.get("task_finalized", False)
    observed["generator_finalized_before_exit"] = observed.get("generator_finalized", False)
    clock_offset = 20000
    loop.run_until_complete(asyncio.sleep(0))
    observed["provider_callbacks"] = sorted(provider_callbacks)
    observed["provider_timer_cancelled"] = provider_timer.cancelled()
    observed["loop_open"] = not loop.is_closed()
    observed["method_overrides"] = [
        name for name in ("create_task", "call_soon", "call_at", "call_soon_threadsafe")
        if name in loop.__dict__
    ]
    Path(__file__).with_name("exit.json").write_text(json.dumps(observed))
    # Cleanup here is only a fallback after observing what the real worker did.
    tasks = list(asyncio.all_tasks(loop))
    for task in tasks:
        task.cancel()
    if tasks:
        loop.run_until_complete(asyncio.gather(*tasks, return_exceptions=True))
    loop.run_until_complete(loop.shutdown_asyncgens())
    loop.run_until_complete(loop.shutdown_default_executor())
    loop.close()
""",
                            ["first"],
                            extra_env={
                                "USE_EAGER_FACTORY": str(eager).lower(),
                                "REGISTRY_ITERATION": iteration,
                            },
                        )
                        self.assertEqual(
                            results,
                            [{"type": "result", "data": {"output": "first"}}],
                        )
                        observed = json.loads((directory / "exit.json").read_text())
                        self.assertNotIn("producer_error", observed)
                        self.assertFalse(observed["writer_finished_inside_snapshot"])
                        for key in (
                            "inherited_request_scope",
                            "threadsafe_post_returned",
                            "producer_finished",
                            "snapshot_triggered",
                            "task_finalized_before_exit",
                            "generator_finalized_before_exit",
                            "cancel_reentered",
                            "loop_open",
                        ):
                            self.assertTrue(observed[key], key)
                        self.assertEqual(
                            observed["provider_callbacks"],
                            ["provider callback", "provider timer"],
                        )
                        self.assertFalse(observed["provider_timer_cancelled"])
                        self.assertEqual(observed["method_overrides"], [])

    def test_drains_request_work_created_when_discarding_callbacks(self) -> None:
        self.assert_work_created_when_discarding_callbacks("loop.create_task")

    def test_drains_direct_tasks_created_when_discarding_callbacks(self) -> None:
        self.assert_work_created_when_discarding_callbacks("asyncio.Task")

    def assert_work_created_when_discarding_callbacks(self, create_task: str) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    results = self.run_worker(
                        directory,
                        """
import asyncio
import atexit
import json
import os
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if os.environ["USE_EAGER_FACTORY"] == "true":
    loop.set_task_factory(asyncio.eager_task_factory)
events = []
child = None
request_timer = None
clock = loop.time
clock_offset = 0
loop.time = lambda: clock() + clock_offset
provider_timer = loop.call_later(1000, events.append, "provider timer")

async def background():
    try:
        await asyncio.Event().wait()
    finally:
        events.append("child finalized")

class Argument:
    def __del__(self):
        global child, request_timer
        child = __CREATE_TASK__(background())
        request_timer = loop.call_later(1000, events.append, "request timer")

async def call_api(prompt, options, context):
    loop.call_later(1000, lambda value: None, Argument())
    return {"output": prompt}

@atexit.register
def finish():
    global clock_offset
    observed = {
        "child_done_before_exit": child is not None and child.done(),
        "request_timer_cancelled": request_timer is not None and request_timer.cancelled(),
        "provider_timer_cancelled": provider_timer.cancelled(),
        "loop_open": not loop.is_closed(),
    }
    clock_offset = 2000
    loop.run_until_complete(asyncio.sleep(0))
    observed["events"] = list(events)
    Path(__file__).with_name("exit.json").write_text(json.dumps(observed))
    # Record the worker's result before cleaning up a failing fixture.
    pending = list(asyncio.all_tasks(loop))
    for task in pending:
        task.cancel()
    if pending:
        loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
    loop.close()
""".replace("__CREATE_TASK__", create_task),
                        ["first"],
                        extra_env={"USE_EAGER_FACTORY": str(eager).lower()},
                    )
                    self.assertEqual(
                        results,
                        [{"type": "result", "data": {"output": "first"}}],
                    )
                    observed = json.loads((directory / "exit.json").read_text())
                    self.assertTrue(observed["child_done_before_exit"])
                    self.assertTrue(observed["request_timer_cancelled"])
                    self.assertFalse(observed["provider_timer_cancelled"])
                    self.assertTrue(observed["loop_open"])
                    self.assertIn("provider timer", observed["events"])
                    self.assertNotIn("request timer", observed["events"])

    def test_dropped_request_generators_finalize_during_the_request(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "abandoned-generators.json"
            source = """
import asyncio
import atexit
import gc
import json
import weakref
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
finalized = []

async def call_api(prompt, options, context):
    released = asyncio.Event()

    async def values():
        try:
            yield "first"
        finally:
            await asyncio.sleep(0)
            finalized.append(prompt)
            released.set()

    generator = values()
    assert await generator.__anext__() == "first"
    reference = weakref.ref(generator)
    del generator
    gc.collect()
    try:
        await asyncio.wait_for(released.wait(), timeout=2)
        output = "released within request"
    except asyncio.TimeoutError:
        output = "release timed out"
    return {
        "output": output,
        "reference_cleared": reference() is None,
        "finalized": list(finalized),
    }

def cleanup():
    state = {
        "finalized_at_exit": list(finalized),
        "loop_open": not loop.is_closed(),
    }
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first", "second"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {
                        "output": "released within request",
                        "reference_cleared": True,
                        "finalized": completed,
                    },
                }
                for completed in (["first"], ["first", "second"])
            ],
        )
        self.assertEqual(
            state,
            {"finalized_at_exit": ["first", "second"], "loop_open": True},
        )

    def test_closes_request_generators_without_closing_provider_generators(
        self,
    ) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager):
                self.assert_request_generators(eager)

    def assert_request_generators(self, eager: bool) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "request-generators.json"
            source = """
import asyncio
import atexit
import contextvars
import json
import sys
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)
finalized = []
request_stream = None
nested_stream = None
cleanup_task = None
hook_events = []

async def cleanup_work():
    try:
        await asyncio.Future()
    finally:
        finalized.append("cleanup task")

async def values(owner):
    global nested_stream, cleanup_task
    try:
        yield owner
        yield owner + " next"
    finally:
        if owner == "request":
            nested_stream = values("nested")
            assert await nested_stream.__anext__() == "nested"
            cleanup_task = asyncio.create_task(cleanup_work())
        await asyncio.sleep(0)
        finalized.append(owner)

provider_stream = values("provider")
assert loop.run_until_complete(provider_stream.__anext__()) == "provider"

async def call_api(prompt, options, context):
    global request_stream
    previous = sys.get_asyncgen_hooks()

    def provider_firstiter(generator):
        hook_events.append("firstiter")
        if previous.firstiter is not None:
            previous.firstiter(generator)

    def provider_finalizer(generator):
        if previous.finalizer is not None:
            previous.finalizer(generator)

    sys.set_asyncgen_hooks(
        firstiter=provider_firstiter, finalizer=provider_finalizer
    )
    request_stream = values("request")
    output = await request_stream.__anext__()
    hooks_checked = loop.create_future()

    def check_hooks():
        current = sys.get_asyncgen_hooks()
        hooks_checked.set_result(
            current.firstiter is provider_firstiter
            and current.finalizer is provider_finalizer
        )

    loop.call_soon(check_hooks, context=contextvars.Context())
    return {"output": output, "hooks_preserved": await hooks_checked}

def cleanup():
    state = {
        "finalized_before_exit": sorted(finalized),
        "cleanup_task_done": cleanup_task is not None and cleanup_task.done(),
        "provider_hook_called": bool(hook_events),
        "loop_open": not loop.is_closed(),
        "call_soon_restored": "call_soon" not in vars(loop),
    }
    try:
        state["provider_next"] = loop.run_until_complete(provider_stream.__anext__())
        loop.run_until_complete(request_stream.aclose())
        if nested_stream is not None:
            loop.run_until_complete(nested_stream.aclose())
        if cleanup_task is not None:
            cleanup_task.cancel()
            loop.run_until_complete(asyncio.gather(cleanup_task, return_exceptions=True))
        loop.run_until_complete(provider_stream.aclose())
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker))).replace("__EAGER__", repr(eager))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"output": "request", "hooks_preserved": True},
                }
            ],
        )
        self.assertEqual(
            state,
            {
                "finalized_before_exit": ["cleanup task", "nested", "request"],
                "cleanup_task_done": True,
                "provider_hook_called": True,
                "loop_open": True,
                "call_soon_restored": True,
                "provider_next": "provider next",
            },
        )

    def test_closes_generators_started_in_request_callbacks(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager):
                self.assert_callback_generators(eager)

    def assert_callback_generators(self, eager: bool) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "callback-generators.json"
            source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)
closed = []
request_streams = []
provider_callback_stream = None
provider_ready = loop.create_future()
provider_started = loop.create_future()

async def values(owner):
    try:
        yield owner
        yield owner + " next"
    finally:
        await asyncio.sleep(0)
        closed.append(owner)

provider_stream = values("provider")
assert loop.run_until_complete(provider_stream.__anext__()) == "provider"

def provider_callback(future):
    global provider_callback_stream
    provider_callback_stream = values("provider callback")
    task = asyncio.ensure_future(provider_callback_stream.__anext__(), loop=loop)
    task.add_done_callback(lambda result: provider_started.set_result(result.result()))

provider_ready.add_done_callback(provider_callback)

async def call_api(prompt, options, context):
    if not provider_ready.done():
        provider_ready.set_result(None)
    provider_value = await provider_started
    ready = loop.create_future()

    def callback():
        stream = values(prompt)
        request_streams.append(stream)
        task = asyncio.ensure_future(stream.__anext__(), loop=loop)
        task.add_done_callback(lambda result: ready.set_result(result.result()))

    if prompt == "soon":
        loop.call_soon(callback)
    else:
        loop.call_later(0, callback)
    return {"output": await ready, "provider": provider_value}

def cleanup():
    state = {
        "closed_before_provider_exit": sorted(closed),
        "request_streams_closed": [stream.ag_frame is None for stream in request_streams],
        "loop_open": not loop.is_closed(),
        "provider_next": loop.run_until_complete(provider_stream.__anext__()),
        "provider_callback_next": loop.run_until_complete(
            provider_callback_stream.__anext__()
        ),
        "method_overrides": sorted(
            set(vars(loop)) & {"create_task", "call_soon", "call_at"}
        ),
    }
    try:
        for stream in request_streams:
            loop.run_until_complete(stream.aclose())
        loop.run_until_complete(provider_stream.aclose())
        loop.run_until_complete(provider_callback_stream.aclose())
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker))).replace("__EAGER__", repr(eager))
            results = self.run_worker(directory, source, ["soon", "later"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"output": prompt, "provider": "provider callback"},
                }
                for prompt in ("soon", "later")
            ],
        )
        self.assertEqual(
            state,
            {
                "closed_before_provider_exit": ["later", "soon"],
                "request_streams_closed": [True, True],
                "loop_open": True,
                "provider_next": "provider next",
                "provider_callback_next": "provider callback next",
                "method_overrides": [],
            },
        )

    def test_tracks_request_descendants_while_a_sync_handler_drives_the_loop(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "sync-request-descendants.json"
            source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
resume = loop.create_future()
child_started = loop.create_future()
executor_release = threading.Event()
request_task = None
request_child = None
cancelled = []

async def child_work():
    try:
        work = loop.run_in_executor(None, executor_release.wait)
        child_started.set_result(None)
        await work
    finally:
        executor_release.set()
        cancelled.append("child")

async def background():
    global request_child
    try:
        await resume
        request_child = asyncio.create_task(child_work())
        await asyncio.Future()
    finally:
        cancelled.append("parent")

async def call_api(prompt, options, context):
    global request_task
    request_task = asyncio.create_task(background())
    await asyncio.sleep(0)
    return {"output": "waiting"}

def call_embedding_api(prompt, options):
    resume.set_result(None)
    loop.run_until_complete(child_started)
    return {"embedding": [1.0], "child_pending": not request_child.done()}

def cleanup():
    state = {
        "parent_done": request_task.done(),
        "child_done": request_child.done(),
        "cancelled": sorted(cancelled),
        "executor_released": executor_release.is_set(),
        "loop_open": not loop.is_closed(),
        "create_task_restored": "create_task" not in vars(loop),
        "call_soon_restored": "call_soon" not in vars(loop),
    }
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                calls=[
                    ("call_api", ["start", {}, {}]),
                    ("call_embedding_api", ["resume", {}]),
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {"type": "result", "data": {"output": "waiting"}},
                {"type": "result", "data": {"embedding": [1.0], "child_pending": True}},
            ],
        )
        self.assertEqual(
            state,
            {
                "parent_done": True,
                "child_done": True,
                "cancelled": ["child", "parent"],
                "executor_released": True,
                "loop_open": True,
                "create_task_restored": True,
                "call_soon_restored": True,
            },
        )

    def test_tracks_empty_context_callbacks_without_claiming_provider_work(
        self,
    ) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for eager in eager_modes:
            with self.subTest(eager=eager):
                self.assert_empty_context_callbacks(eager)

    def assert_empty_context_callbacks(self, eager: bool) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "context-callbacks.json"
            source = """
import asyncio
import atexit
import contextvars
import json
import sys
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
task_context = contextvars.Context()
probe = contextvars.ContextVar("provider_probe", default="unchanged")
provider_ready = loop.create_future()
children_ready = loop.create_future()
provider_children = []
provider_cancelled = []
request_children = []
request_cancelled = []
request_contexts = []
request_coroutine = None
request_task = None
releases = [threading.Event(), threading.Event()]
factory_state = {}

def provider_factory(task_loop, coroutine, **kwargs):
    if coroutine is request_coroutine:
        factory_state["original_coroutine"] = True
        factory_state["original_context"] = (
            kwargs.get("context") is task_context
            if sys.version_info >= (3, 11)
            else "native-copy"
        )
    if sys.version_info >= (3, 12):
        kwargs["eager_start"] = __EAGER__
    task = asyncio.Task(coroutine, loop=task_loop, **kwargs)
    if coroutine is request_coroutine:
        factory_state["eager_started"] = task_context.get(probe) == "changed"
    return task

loop.set_task_factory(provider_factory)

async def provider_child(name):
    try:
        await asyncio.Future()
    finally:
        provider_cancelled.append(name)

async def provider_work():
    try:
        await provider_ready
        provider_children.append(asyncio.create_task(provider_child("task child")))
        await asyncio.Future()
    finally:
        provider_cancelled.append("parent")

def provider_callback(future):
    provider_children.append(asyncio.create_task(provider_child("callback child")))

provider_ready.add_done_callback(provider_callback)
provider_task = loop.create_task(provider_work())
loop.run_until_complete(asyncio.sleep(0))

async def request_child(index):
    try:
        work = loop.run_in_executor(None, releases[index].wait)
        request_contexts.append(probe.get())
        if len(request_contexts) == 2:
            children_ready.set_result(None)
        await work
    finally:
        releases[index].set()
        request_cancelled.append(index)

def start_child(index):
    request_children.append(asyncio.create_task(request_child(index)))

async def background():
    assert probe.get() == "unchanged"
    probe.set("changed")
    try:
        provider_ready.set_result(None)
        loop.call_soon(start_child, 0)
        loop.call_later(0, start_child, 1)
        await asyncio.Future()
    finally:
        request_cancelled.append("parent")

async def call_api(prompt, options, context):
    global request_coroutine, request_task
    request_coroutine = background()
    if sys.version_info >= (3, 11):
        request_task = loop.create_task(request_coroutine, context=task_context)
    else:
        request_task = task_context.run(loop.create_task, request_coroutine)
    await children_ready
    await asyncio.sleep(0)
    return {"output": prompt, "contexts": list(request_contexts)}

def cleanup():
    state = {
        "parent_done": request_task.done(),
        "children_done": len(request_children) == 2 and all(
            task.done() for task in request_children
        ),
        "request_cancelled": len(request_cancelled) == 3,
        "executors_released": all(event.is_set() for event in releases),
        "provider_pending": not provider_task.done(),
        "provider_children_pending": len(provider_children) == 2 and all(
            not task.done() for task in provider_children
        ),
        "provider_cancelled": list(provider_cancelled),
        "factory": factory_state,
        "factory_preserved": loop.get_task_factory() is provider_factory,
        "context_keys": sorted(variable.name for variable in task_context),
        "context_value": task_context.get(probe),
        "call_soon_restored": "call_soon" not in vars(loop),
    }
    try:
        provider_task.cancel()
        for task in provider_children:
            task.cancel()
        loop.run_until_complete(
            asyncio.gather(provider_task, *provider_children, return_exceptions=True)
        )
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker))).replace("__EAGER__", repr(eager))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"output": "first", "contexts": ["changed", "changed"]},
                }
            ],
        )
        self.assertEqual(
            state,
            {
                "parent_done": True,
                "children_done": True,
                "request_cancelled": True,
                "executors_released": True,
                "provider_pending": True,
                "provider_children_pending": True,
                "provider_cancelled": [],
                "factory": {
                    "original_coroutine": True,
                    "eager_started": eager,
                    "original_context": True
                    if sys.version_info >= (3, 11)
                    else "native-copy",
                },
                "factory_preserved": True,
                "context_keys": ["provider_probe"]
                if sys.version_info >= (3, 11)
                else [],
                "context_value": "changed" if sys.version_info >= (3, 11) else None,
                "call_soon_restored": True,
            },
        )

    def test_drains_request_tasks_created_after_a_factory_replacement(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "replacement-factory-cleanup.json"
            source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
executor_release = threading.Event()
request_task = None
factory_calls = []

async def provider_work():
    await asyncio.Future()

provider_task = loop.create_task(provider_work())
loop.run_until_complete(asyncio.sleep(0))

def replacement_factory(task_loop, coroutine, **kwargs):
    factory_calls.append(getattr(coroutine, "__qualname__", type(coroutine).__qualname__))
    return asyncio.Task(coroutine, loop=task_loop, **kwargs)

async def background():
    try:
        await loop.run_in_executor(None, executor_release.wait)
    finally:
        executor_release.set()

async def call_api(prompt, options, context):
    global request_task
    loop.set_task_factory(replacement_factory)
    request_task = asyncio.create_task(background())
    await asyncio.sleep(0)
    return {"output": prompt, "request_pending": not request_task.done()}

def cleanup():
    state = {
        "registered": asyncio.get_event_loop() is loop,
        "open": not loop.is_closed(),
        "request_cancelled": request_task.cancelled(),
        "executor_released": executor_release.is_set(),
        "provider_pending": not provider_task.done(),
        "factory_preserved": loop.get_task_factory() is replacement_factory,
        "factory_saw_background": "background" in factory_calls,
        "create_task_restored": "create_task" not in vars(loop),
    }
    try:
        provider_task.cancel()
        loop.run_until_complete(asyncio.gather(provider_task, return_exceptions=True))
        loop.run_until_complete(loop.shutdown_default_executor())
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["start"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "start", "request_pending": True}}],
        )
        self.assertEqual(
            state,
            {
                "registered": True,
                "open": True,
                "request_cancelled": True,
                "executor_released": True,
                "provider_pending": True,
                "factory_preserved": True,
                "factory_saw_background": True,
                "create_task_restored": True,
            },
        )

    def test_preserves_loop_registered_during_a_sync_handler(self) -> None:
        for async_before, async_after, expected_worker_closed in (
            (False, False, None),
            (False, True, False),
            (True, True, True),
        ):
            with self.subTest(async_before=async_before, async_after=async_after):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "dynamic-loop.json"
                    source = """
import asyncio
import atexit
import json
from pathlib import Path

provider_loop = None
worker_loop = None

def call_embedding_api(prompt, options):
    global provider_loop
    provider_loop = asyncio.new_event_loop()
    asyncio.set_event_loop(provider_loop)
    return {"embedding": [1.0]}

async def call_api(prompt, options, context):
    global worker_loop
    if worker_loop is None:
        worker_loop = asyncio.get_running_loop()
    await asyncio.sleep(0)
    return {
        "output": prompt,
        "uses_worker_loop": asyncio.get_running_loop() is worker_loop,
    }

async def flush():
    await asyncio.sleep(0)
    return "flushed"

def cleanup():
    state = {
        "registered": asyncio.get_event_loop() is provider_loop,
        "provider_open": not provider_loop.is_closed(),
        "worker_closed": worker_loop.is_closed() if worker_loop is not None else None,
    }
    try:
        state["value"] = asyncio.get_event_loop().run_until_complete(flush())
    finally:
        provider_loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
                    calls = []
                    if async_before:
                        calls.append(("call_api", ["initialize worker", {}, {}]))
                    calls.append(("call_embedding_api", ["register", {}]))
                    if async_after:
                        calls.append(("call_api", ["after registration", {}, {}]))
                    results = self.run_worker(directory, source, calls=calls)
                    state = json.loads(marker.read_text(encoding="utf-8"))

                expected = []
                if async_before:
                    expected.append(
                        {
                            "type": "result",
                            "data": {
                                "output": "initialize worker",
                                "uses_worker_loop": True,
                            },
                        }
                    )
                expected.append({"type": "result", "data": {"embedding": [1.0]}})
                if async_after:
                    expected.append(
                        {
                            "type": "result",
                            "data": {
                                "output": "after registration",
                                "uses_worker_loop": True,
                            },
                        }
                    )
                self.assertEqual(results, expected)
                self.assertEqual(
                    state,
                    {
                        "registered": True,
                        "provider_open": True,
                        "worker_closed": expected_worker_closed,
                        "value": "flushed",
                    },
                )

    def test_keeps_a_task_factory_replaced_by_the_provider(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "task-factory.json"
            source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
factory_calls = []
create_task_calls = []
original_create_task = loop.create_task

def replacement_factory(task_loop, coroutine, **kwargs):
    factory_calls.append(getattr(coroutine, "__qualname__", type(coroutine).__qualname__))
    return asyncio.Task(coroutine, loop=task_loop, **kwargs)

def replacement_create_task(coroutine, **kwargs):
    create_task_calls.append(getattr(coroutine, "__qualname__", type(coroutine).__qualname__))
    return original_create_task(coroutine, **kwargs)

async def call_api(prompt, options, context):
    loop.set_task_factory(replacement_factory)
    loop.create_task = replacement_create_task
    await asyncio.sleep(0)
    return {"output": prompt}

def cleanup():
    state = {
        "registered": asyncio.get_event_loop() is loop,
        "factory_preserved": loop.get_task_factory() is replacement_factory,
        "factory_delegated": "call_api" in factory_calls,
        "create_task_preserved": loop.create_task is replacement_create_task,
        "create_task_delegated": "call_api" in create_task_calls,
        "open": not loop.is_closed(),
    }
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first", "second"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {"type": "result", "data": {"output": prompt}}
                for prompt in ("first", "second")
            ],
        )
        self.assertEqual(
            state,
            {
                "registered": True,
                "factory_preserved": True,
                "factory_delegated": True,
                "create_task_preserved": True,
                "create_task_delegated": True,
                "open": True,
            },
        )

    def test_sync_dispatch_keeps_the_providers_running_loop_registered(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "running-sync-loop.json"
            source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

provider_loop = asyncio.new_event_loop()
asyncio.set_event_loop(provider_loop)
started = threading.Event()
provider_thread = threading.Thread(target=provider_loop.run_forever, daemon=True)

def cleanup():
    state = {
        "registered": asyncio.get_event_loop() is provider_loop,
        "running": provider_loop.is_running(),
        "open": not provider_loop.is_closed(),
    }
    try:
        provider_loop.call_soon_threadsafe(provider_loop.stop)
        provider_thread.join(timeout=5)
        state["thread_stopped"] = not provider_thread.is_alive()
        if not provider_thread.is_alive():
            provider_loop.close()
        state["closed"] = provider_loop.is_closed()
    finally:
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
provider_loop.call_soon(started.set)
provider_thread.start()
if not started.wait(timeout=5):
    raise RuntimeError("provider loop did not start")

async def identify_thread():
    return threading.get_ident()

def call_embedding_api(prompt, options):
    current = asyncio.get_event_loop()
    pending = asyncio.run_coroutine_threadsafe(identify_thread(), current)
    try:
        thread_id = pending.result(timeout=5)
    finally:
        if not pending.done():
            pending.cancel()
    return {
        "embedding": [1.0],
        "registered_provider": current is provider_loop,
        "background_thread": thread_id == provider_thread.ident,
    }

async def call_api(prompt, options, context):
    if prompt == "fail":
        raise ValueError("async provider failure")
    loop = asyncio.get_running_loop()
    await asyncio.sleep(0)
    return {
        "output": prompt,
        "loop_id": id(loop),
        "uses_provider_loop": loop is provider_loop,
    }
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                calls=[
                    ("call_embedding_api", ["before async", {}]),
                    ("call_api", ["first async", {}, {}]),
                    ("call_api", ["fail", {}, {}]),
                    ("call_embedding_api", ["after async failure", {}]),
                    ("call_api", ["reuse async", {}, {}]),
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            [result["type"] for result in results],
            ["result", "result", "error", "result", "result"],
            results,
        )
        for index in (0, 3):
            self.assertEqual(
                results[index]["data"],
                {
                    "embedding": [1.0],
                    "registered_provider": True,
                    "background_thread": True,
                },
            )
        self.assertEqual(results[2]["error"], "async provider failure")
        self.assertEqual(results[1]["data"]["output"], "first async")
        self.assertEqual(results[4]["data"]["output"], "reuse async")
        self.assertEqual(results[1]["data"]["loop_id"], results[4]["data"]["loop_id"])
        self.assertFalse(results[1]["data"]["uses_provider_loop"])
        self.assertFalse(results[4]["data"]["uses_provider_loop"])
        self.assertEqual(
            state,
            {
                "registered": True,
                "running": True,
                "open": True,
                "thread_stopped": True,
                "closed": True,
            },
        )

    def test_sync_provider_tasks_remain_available_to_its_exit_hook(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "sync-flush-tasks.json"
            source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
release = asyncio.Event()
tasks = []
flushed = []

async def flush(prompt):
    await release.wait()
    flushed.append(prompt)
    return prompt

async def call_embedding_api(prompt, options):
    await asyncio.sleep(0)
    return {"embedding": [1.0], "uses_provider_loop": asyncio.get_running_loop() is loop}

def call_api(prompt, options, context):
    tasks.append(loop.create_task(flush(prompt)))
    loop.run_until_complete(asyncio.sleep(0))
    return {"output": prompt}

def cleanup():
    state = {
        "registered": asyncio.get_event_loop() is loop,
        "open": not loop.is_closed(),
        "pending": [not task.done() for task in tasks],
        "cancelled": [task.cancelled() for task in tasks],
    }
    try:
        release.set()
        state["results"] = loop.run_until_complete(asyncio.gather(*tasks))
        state["flushed"] = flushed
    except BaseException as error:
        state["error"] = type(error).__name__
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                calls=[
                    ("call_embedding_api", ["borrow provider loop", {}]),
                    ("call_api", ["first", {}, {}]),
                    ("call_api", ["second", {}, {}]),
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"embedding": [1.0], "uses_provider_loop": True},
                },
                *[
                    {"type": "result", "data": {"output": prompt}}
                    for prompt in ("first", "second")
                ],
            ],
        )
        self.assertEqual(
            state,
            {
                "registered": True,
                "open": True,
                "pending": [True, True],
                "cancelled": [False, False],
                "results": ["first", "second"],
                "flushed": ["first", "second"],
            },
        )

    def test_sync_provider_creates_its_own_loop_after_an_async_request(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "sync-after-async-loop.json"
            source = """
import asyncio
import atexit
import json
from pathlib import Path

worker_loop = None
provider_loop = None

async def call_api(prompt, options, context):
    global worker_loop
    current = asyncio.get_running_loop()
    if worker_loop is None:
        worker_loop = current
    await asyncio.sleep(0)
    return {"output": prompt, "uses_worker_loop": current is worker_loop}

def call_embedding_api(prompt, options):
    global provider_loop
    created = False
    try:
        provider_loop = asyncio.get_event_loop()
    except RuntimeError:
        provider_loop = asyncio.new_event_loop()
        asyncio.set_event_loop(provider_loop)
        created = True
    return {
        "embedding": [1.0],
        "created": created,
        "uses_worker_loop": provider_loop is worker_loop,
    }

async def flush():
    await asyncio.sleep(0)
    return "flushed"

def cleanup():
    try:
        current = asyncio.get_event_loop()
    except RuntimeError:
        current = None
    state = {
        "registered": current is provider_loop,
        "provider_open": not provider_loop.is_closed(),
        "worker_closed": worker_loop.is_closed(),
        "separate_loops": provider_loop is not worker_loop,
    }
    try:
        if not provider_loop.is_closed():
            state["value"] = provider_loop.run_until_complete(flush())
            provider_loop.close()
        state["provider_closed"] = provider_loop.is_closed()
    finally:
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                calls=[
                    ("call_api", ["initialize worker", {}, {}]),
                    ("call_embedding_api", ["initialize provider", {}]),
                    ("call_api", ["reuse worker", {}, {}]),
                    ("call_embedding_api", ["reuse provider", {}]),
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"output": "initialize worker", "uses_worker_loop": True},
                },
                {
                    "type": "result",
                    "data": {
                        "embedding": [1.0],
                        "created": True,
                        "uses_worker_loop": False,
                    },
                },
                {
                    "type": "result",
                    "data": {"output": "reuse worker", "uses_worker_loop": True},
                },
                {
                    "type": "result",
                    "data": {
                        "embedding": [1.0],
                        "created": False,
                        "uses_worker_loop": False,
                    },
                },
            ],
            state,
        )
        self.assertEqual(
            state,
            {
                "registered": True,
                "provider_open": True,
                "worker_closed": True,
                "separate_loops": True,
                "value": "flushed",
                "provider_closed": True,
            },
        )

    def test_sync_lazy_loop_keeps_native_lookup_and_exit_hook_behavior(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "lazy-sync-loop.json"
            source = """
import asyncio
import atexit
import json
from pathlib import Path

provider_loop = None

async def value(text):
    await asyncio.sleep(0)
    return text

def call_api(prompt, options, context):
    global provider_loop
    provider_loop = asyncio.get_event_loop()
    return {"output": provider_loop.run_until_complete(value(prompt))}

def cleanup():
    state = {"created": provider_loop is not None}
    try:
        if provider_loop is not None:
            state["open_before_cleanup"] = not provider_loop.is_closed()
            if not provider_loop.is_closed():
                state["registered"] = asyncio.get_event_loop() is provider_loop
                state["value"] = provider_loop.run_until_complete(value("flushed"))
                provider_loop.close()
            state["closed_after_cleanup"] = provider_loop.is_closed()
    finally:
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                ["first", "second"],
                extra_env={"PYTHONWARNINGS": "default"},
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        if sys.version_info >= (3, 14):
            self.assertEqual([result["type"] for result in results], ["error", "error"])
            for result in results:
                self.assertIn("There is no current event loop", result["error"])
            self.assertEqual(state, {"created": False})
        else:
            self.assertEqual(
                results,
                [
                    {"type": "result", "data": {"output": prompt}}
                    for prompt in ("first", "second")
                ],
            )
            self.assertEqual(
                state,
                {
                    "created": True,
                    "open_before_cleanup": True,
                    "registered": True,
                    "value": "flushed",
                    "closed_after_cleanup": True,
                },
            )


if __name__ == "__main__":
    unittest.main()
