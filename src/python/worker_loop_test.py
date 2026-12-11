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

    def test_closes_request_generators_first_iterated_between_calls(self) -> None:
        for replace_iteration in (False, True):
            with self.subTest(replace_iteration=replace_iteration):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "between-call-generators.json"
                    source = """
import asyncio
import atexit
import json
import sys
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
release = asyncio.Event()
thread_started = threading.Event()
generators_started = threading.Event()
generators = {}
flushed = []
request_task = None
thread = None
thread_hooks_restored = None
initial_hooks = sys.get_asyncgen_hooks()
native_iteration = loop._run_once

def provider_iteration(*args, **kwargs):
    return native_iteration(*args, **kwargs)

async def stream(name):
    try:
        yield name
    finally:
        await asyncio.sleep(0)
        flushed.append(name)

async def start_generator(name):
    await release.wait()
    generator = stream(name)
    await generator.__anext__()
    generators[name] = generator
    if len(generators) == 2:
        generators_started.set()

provider_task = loop.create_task(start_generator('provider'))

async def warm(prompt, options, context):
    global request_task
    request_task = loop.create_task(start_generator('request'))
    await asyncio.sleep(0)
    return {'output': 'request-started'}

def move(prompt, options, context):
    global thread
    def drive():
        global thread_hooks_restored
        hooks = sys.get_asyncgen_hooks()
        asyncio.set_event_loop(loop)
        loop.call_soon(thread_started.set)
        loop.run_forever()
        thread_hooks_restored = sys.get_asyncgen_hooks() == hooks
    thread = threading.Thread(target=drive, daemon=True)
    thread.start()
    if not thread_started.wait(5):
        raise RuntimeError('provider loop did not start')
    return {'output': 'provider-thread-running'}

async def again(prompt, options, context):
    loop.call_soon_threadsafe(release.set)
    async def wait_for_generators():
        while not generators_started.is_set() or not request_task.done() or not provider_task.done():
            await asyncio.sleep(0.001)
    await asyncio.wait_for(wait_for_generators(), 5)
    if __REPLACE_ITERATION__:
        loop._run_once = provider_iteration
    return {'output': 'originating-tasks-complete'}

@atexit.register
def observe_then_provider_cleanup():
    state = {
        'originating_tasks_done': [request_task.done(), provider_task.done()],
        'request_closed': generators['request'].ag_frame is None,
        'provider_open': generators['provider'].ag_frame is not None,
        'flushed_before_provider_exit': list(flushed),
        'provider_loop_running': loop.is_running(),
        'provider_loop_open': not loop.is_closed(),
        'provider_registration_preserved': asyncio.get_event_loop() is loop,
        'methods_restored': all(name not in vars(loop) for name in ('create_task', 'call_soon')),
        'iteration_restored': loop._run_once is provider_iteration if __REPLACE_ITERATION__ else '_run_once' not in vars(loop),
        'main_hooks_restored': sys.get_asyncgen_hooks() == initial_hooks,
    }
    loop.call_soon_threadsafe(loop.stop)
    thread.join(5)
    if thread.is_alive():
        raise RuntimeError('provider thread did not stop')
    state['thread_hooks_restored'] = thread_hooks_restored
    loop.run_until_complete(asyncio.gather(*(generator.aclose() for generator in generators.values())))
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding='utf-8')
""".replace("__MARKER__", repr(str(marker))).replace(
                        "__REPLACE_ITERATION__", repr(replace_iteration)
                    )
                    results = self.run_worker(
                        directory,
                        source,
                        calls=[
                            (name, ["test", {}, {}])
                            for name in ("warm", "move", "again")
                        ],
                    )
                    state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results,
                    [
                        {"type": "result", "data": {"output": output}}
                        for output in (
                            "request-started",
                            "provider-thread-running",
                            "originating-tasks-complete",
                        )
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "originating_tasks_done": [True, True],
                        "request_closed": True,
                        "provider_open": True,
                        "flushed_before_provider_exit": ["request"],
                        "provider_loop_running": True,
                        "provider_loop_open": True,
                        "provider_registration_preserved": True,
                        "methods_restored": True,
                        "iteration_restored": True,
                        "main_hooks_restored": True,
                        "thread_hooks_restored": True,
                    },
                )

    def test_preserves_provider_registration_while_draining_retired_loops(self) -> None:
        for register_during_cleanup in (False, True):
            with (
                self.subTest(register_during_cleanup=register_during_cleanup),
                tempfile.TemporaryDirectory() as temp,
            ):
                directory = Path(temp)
                marker = directory / "provider-registration.json"
                source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

old_loop = asyncio.new_event_loop()
asyncio.set_event_loop(old_loop)
thread = None
started = threading.Event()
old_request = None
replacement_loop = None
replacement_request = None
third_loop = None
third_future = None
third_provider_task = None
cleanup_loop = None
cleanup_future = None
flushed = []


async def provider_work():
    await asyncio.Event().wait()


old_provider_task = old_loop.create_task(provider_work())


async def old_work():
    try:
        await asyncio.Event().wait()
    finally:
        await asyncio.sleep(0)
        flushed.append('old')


async def replacement_work():
    global cleanup_loop, cleanup_future
    try:
        await asyncio.Event().wait()
    finally:
        await asyncio.sleep(0)
        flushed.append('replacement')
        if __REGISTER_DURING_CLEANUP__:
            cleanup_loop = asyncio.new_event_loop()
            cleanup_future = cleanup_loop.create_future()
            asyncio.set_event_loop(cleanup_loop)


async def warm(prompt, options, context):
    global old_request
    old_request = asyncio.create_task(old_work())
    await asyncio.sleep(0)
    return {'output': 'warmed'}


def move(prompt, options, context):
    global thread

    def drive():
        asyncio.set_event_loop(old_loop)
        old_loop.call_soon(started.set)
        old_loop.run_forever()

    thread = threading.Thread(target=drive, daemon=True)
    thread.start()
    if not started.wait(5):
        raise RuntimeError('provider loop did not start')
    return {'output': 'moved'}


async def again(prompt, options, context):
    global replacement_loop, replacement_request
    replacement_loop = asyncio.get_running_loop()
    replacement_request = asyncio.create_task(replacement_work())
    await asyncio.sleep(0)
    return {'output': 'replacement' if replacement_loop is not old_loop else 'borrowed'}


def settle(prompt, options, context):
    global third_loop, third_future, third_provider_task
    old_loop.call_soon_threadsafe(old_loop.stop)
    thread.join(5)
    if thread.is_alive():
        raise RuntimeError('provider loop did not stop')
    third_loop = asyncio.new_event_loop()
    third_future = third_loop.create_future()
    third_provider_task = third_loop.create_task(provider_work())
    asyncio.set_event_loop(third_loop)
    return {'output': 'registered'}


async def await_provider_future(future):
    return await future


@atexit.register
def finish():
    expected_loop = cleanup_loop if __REGISTER_DURING_CLEANUP__ else third_loop
    expected_future = cleanup_future if __REGISTER_DURING_CLEANUP__ else third_future
    registered = asyncio.get_event_loop()
    state = {
        'registered_expected_provider_loop': registered is expected_loop,
        'old_request_done': old_request.done(),
        'replacement_request_done': replacement_request.done(),
        'flushed': sorted(flushed),
        'old_provider_task_pending': not old_provider_task.done(),
        'third_provider_task_pending': not third_provider_task.done(),
        'old_provider_loop_open': not old_loop.is_closed(),
        'third_provider_loop_open': not third_loop.is_closed(),
        'expected_provider_loop_open': not expected_loop.is_closed(),
        'replacement_worker_loop_closed': replacement_loop.is_closed(),
    }
    expected_loop.call_soon(expected_future.set_result, 'provider exit')
    try:
        state['provider_exit_future'] = registered.run_until_complete(
            await_provider_future(expected_future)
        )
        state['provider_exit_error'] = None
    except Exception as error:
        state['provider_exit_future'] = None
        state['provider_exit_error'] = type(error).__name__ + ': ' + str(error)
    finally:
        for target in (old_loop, third_loop, cleanup_loop):
            if target is None or target.is_closed():
                continue
            pending = asyncio.all_tasks(target)
            for task in pending:
                task.cancel()
            if pending:
                target.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            target.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding='utf-8')

""".replace("__MARKER__", repr(str(marker))).replace(
                    "__REGISTER_DURING_CLEANUP__", repr(register_during_cleanup)
                )
                results = self.run_worker(
                    directory,
                    source,
                    calls=[
                        (name, ["test", {}, {}])
                        for name in ("warm", "move", "again", "settle")
                    ],
                )
                state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results,
                    [
                        {"type": "result", "data": {"output": output}}
                        for output in ("warmed", "moved", "replacement", "registered")
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "registered_expected_provider_loop": True,
                        "old_request_done": True,
                        "replacement_request_done": True,
                        "flushed": ["old", "replacement"],
                        "old_provider_task_pending": True,
                        "third_provider_task_pending": True,
                        "old_provider_loop_open": True,
                        "third_provider_loop_open": True,
                        "expected_provider_loop_open": True,
                        "replacement_worker_loop_closed": True,
                        "provider_exit_future": "provider exit",
                        "provider_exit_error": None,
                    },
                )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_provider_read_pipe_transports_during_requests(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            source = """
import asyncio
import atexit
import json
import os
from pathlib import Path

root = Path(__file__).parent
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
request = None
original_factory = loop._make_read_pipe_transport

async def pipe():
    read_fd, write_fd = os.pipe()
    reader = asyncio.StreamReader(limit=1)
    protocol = asyncio.StreamReaderProtocol(reader)
    transport, _ = await loop.connect_read_pipe(
        lambda: protocol, os.fdopen(read_fd, 'rb', buffering=0)
    )
    return reader, transport, write_fd

provider = loop.run_until_complete(pipe())
os.write(provider[2], b'abc')

async def paused():
    while not provider[1]._paused:
        await asyncio.sleep(0)

loop.run_until_complete(asyncio.wait_for(paused(), 2))
assert provider[1]._fileno not in loop._selector.get_map()
assert provider[1]._fileno not in loop._transports

async def call_api(prompt, options, context):
    global request
    value = await provider[0].readexactly(3)
    request = await pipe()
    return {'output': value.decode()}

@atexit.register
def observe():
    state = {
        'provider_reader_registered': provider[1]._fileno in loop._selector.get_map(),
        'request_reader_registered': request[1]._fileno in loop._selector.get_map(),
        'loop_open': not loop.is_closed(),
        'loop_registered': asyncio.get_event_loop() is loop,
        'factory_restored': loop._make_read_pipe_transport == original_factory,
    }
    os.write(provider[2], b'Z')
    try:
        value = loop.run_until_complete(asyncio.wait_for(provider[0].readexactly(1), 2))
        state['exit_read'] = value.decode()
    except asyncio.TimeoutError:
        state['exit_read'] = 'timeout'
    (root / 'exit-observation.json').write_text(json.dumps(state))
    for _reader, transport, write_fd in (provider, request):
        transport.close()
        os.close(write_fd)
    loop.run_until_complete(asyncio.sleep(0))
    loop.close()
"""
            results = self.run_worker(directory, source, ["first"])
            observed = json.loads((directory / "exit-observation.json").read_text())
            self.assertEqual(results, [{"type": "result", "data": {"output": "abc"}}])
            self.assertEqual(
                observed,
                {
                    "provider_reader_registered": True,
                    "request_reader_registered": False,
                    "loop_open": True,
                    "loop_registered": True,
                    "factory_restored": True,
                    "exit_read": "Z",
                },
            )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_provider_write_pipe_transports_during_requests(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            source = """
import asyncio
import atexit
import json
import os
from pathlib import Path

root = Path(__file__).parent
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
request = None
original_factory = loop._make_write_pipe_transport
payload = b'x' * (1024 * 1024)

async def pipe():
    read_fd, write_fd = os.pipe()
    os.set_blocking(read_fd, False)
    transport, _ = await loop.connect_write_pipe(
        asyncio.Protocol, os.fdopen(write_fd, 'wb', buffering=0)
    )
    return read_fd, transport

provider = loop.run_until_complete(pipe())
assert provider[1]._fileno not in loop._transports

async def call_api(prompt, options, context):
    global request
    provider[1].write(payload)
    request = await pipe()
    request[1].write(payload)
    assert provider[1]._buffer and request[1]._buffer
    return {'output': 'buffered'}

def writer_present(transport):
    try:
        return loop._selector.get_key(transport._fileno).data[1] is not None
    except KeyError:
        return False

@atexit.register
def observe():
    state = {
        'provider_writer_registered': writer_present(provider[1]),
        'request_writer_registered': writer_present(request[1]),
        'request_reader_registered': request[1]._fileno in loop._selector.get_map(),
        'loop_open': not loop.is_closed(),
        'loop_registered': asyncio.get_event_loop() is loop,
        'factory_restored': loop._make_write_pipe_transport == original_factory,
    }
    received = bytearray()

    async def drain():
        while len(received) < len(payload):
            try:
                received.extend(os.read(provider[0], len(payload)))
            except BlockingIOError:
                pass
            await asyncio.sleep(0)

    try:
        loop.run_until_complete(asyncio.wait_for(drain(), 2))
        state['exit_flush'] = bytes(received) == payload
    except asyncio.TimeoutError:
        state['exit_flush'] = False
    state['received_bytes'] = len(received)
    (root / 'exit-observation.json').write_text(json.dumps(state))
    for read_fd, transport in (provider, request):
        transport.abort()
        os.close(read_fd)
    loop.run_until_complete(asyncio.sleep(0))
    loop.close()
"""
            results = self.run_worker(directory, source, ["first"])
            observed = json.loads((directory / "exit-observation.json").read_text())
            self.assertEqual(
                results, [{"type": "result", "data": {"output": "buffered"}}]
            )
            self.assertEqual(
                observed,
                {
                    "provider_writer_registered": True,
                    "request_writer_registered": False,
                    "request_reader_registered": False,
                    "loop_open": True,
                    "loop_registered": True,
                    "factory_restored": True,
                    "exit_flush": True,
                    "received_bytes": 1048576,
                },
            )

    def test_recovers_request_descendants_created_between_calls(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "between-call-descendants.json"
            source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
release = asyncio.Event()
started = threading.Event()
children_started = threading.Event()
children = {}
flushed = []
request_task = None
thread = None
methods_restored_between_calls = None

async def child(name):
    children[name] = asyncio.current_task()
    if len(children) == 2:
        children_started.set()
    try:
        await asyncio.Future()
    finally:
        await asyncio.sleep(0)
        flushed.append(name + " child")

async def parent(name):
    try:
        await release.wait()
        asyncio.create_task(child(name))
        await asyncio.Future()
    finally:
        await asyncio.sleep(0)
        flushed.append(name + " parent")

provider_task = loop.create_task(parent("provider"))

async def warm(prompt, options, context):
    global request_task
    request_task = loop.create_task(parent("request"))
    await asyncio.sleep(0)
    return {"output": "request-started"}

def move(prompt, options, context):
    global thread
    def drive():
        asyncio.set_event_loop(loop)
        loop.call_soon(started.set)
        loop.run_forever()
    thread = threading.Thread(target=drive, daemon=True)
    thread.start()
    if not started.wait(5):
        raise RuntimeError("provider loop did not start")
    return {"output": "provider-thread-running"}

async def again(prompt, options, context):
    global methods_restored_between_calls
    methods_restored_between_calls = all(
        name not in vars(loop) for name in ("create_task", "call_soon", "run_in_executor")
    )
    loop.call_soon_threadsafe(release.set)
    async def wait_for_children():
        while not children_started.is_set():
            await asyncio.sleep(0.001)
    await asyncio.wait_for(wait_for_children(), 5)
    return {"output": "replacement-loop" if asyncio.get_running_loop() is not loop else "borrowed-loop"}

@atexit.register
def observe_then_provider_cleanup():
    state = {
        "request_parent_done": request_task.done(),
        "request_child_done": children["request"].done(),
        "flushed": sorted(flushed),
        "provider_parent_pending": not provider_task.done(),
        "provider_child_pending": not children["provider"].done(),
        "provider_loop_running": loop.is_running(),
        "provider_loop_open": not loop.is_closed(),
        "provider_registration_preserved": asyncio.get_event_loop() is loop,
        "methods_restored_between_calls": methods_restored_between_calls,
    }
    loop.call_soon_threadsafe(loop.stop)
    thread.join(5)
    if thread.is_alive():
        raise RuntimeError("provider thread did not stop")
    pending = asyncio.all_tasks(loop)
    for task in pending:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                calls=[(name, ["test", {}, {}]) for name in ("warm", "move", "again")],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(
            results,
            [
                {"type": "result", "data": {"output": "request-started"}},
                {"type": "result", "data": {"output": "provider-thread-running"}},
                {"type": "result", "data": {"output": "replacement-loop"}},
            ],
        )
        self.assertEqual(
            state,
            {
                "request_parent_done": True,
                "request_child_done": True,
                "flushed": ["request child", "request parent"],
                "provider_parent_pending": True,
                "provider_child_pending": True,
                "provider_loop_running": True,
                "provider_loop_open": True,
                "provider_registration_preserved": True,
                "methods_restored_between_calls": True,
            },
        )

    def test_starts_running_loop_cleanup_before_waiting_on_current_loop(self) -> None:
        for names in (("warm", "move", "again"), ("warm", "move"), ("move",)):
            with self.subTest(calls=names), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                marker = directory / "cross-loop-finalizers.json"
                source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

root = Path(__MARKER__).parent
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
request_task = None
current_task = None
current_loop = None
old_flushed = None
thread = None
started = threading.Event()


async def provider_job():
    await asyncio.Event().wait()


provider_task = loop.create_task(provider_job())


async def old_request_job():
    try:
        await asyncio.Event().wait()
    finally:
        await asyncio.sleep(0.01)
        (root / 'old-flushed.txt').write_text('flushed')
        if current_loop is not None:
            current_loop.call_soon_threadsafe(old_flushed.set)


async def current_request_job():
    try:
        await asyncio.Event().wait()
    finally:
        (root / 'current-finalizing.txt').write_text('waiting')
        await old_flushed.wait()
        await asyncio.sleep(0.01)
        (root / 'current-flushed.txt').write_text('flushed')


async def warm(prompt, options, context):
    global request_task
    request_task = asyncio.create_task(old_request_job())
    await asyncio.sleep(0)
    return {'output': 'old-request-started'}


def move(prompt, options, context):
    global thread

    def drive():
        asyncio.set_event_loop(loop)
        loop.call_soon(started.set)
        loop.run_forever()

    thread = threading.Thread(target=drive, daemon=True)
    thread.start()
    if not started.wait(5):
        raise RuntimeError('provider loop did not start')
    return {'output': 'provider-thread-running'}


async def again(prompt, options, context):
    global current_task, current_loop, old_flushed
    current_loop = asyncio.get_running_loop()
    old_flushed = asyncio.Event()
    current_task = asyncio.create_task(current_request_job())
    await asyncio.sleep(0)
    return {'output': 'replacement-loop' if current_loop is not loop else 'borrowed-loop'}


@atexit.register
def observe_then_provider_cleanup():
    state = {
        'old_flush_finished_before_provider_exit': (root / 'old-flushed.txt').exists(),
        'current_flush_finished_before_provider_exit': (root / 'current-flushed.txt').exists(),
        'old_request_done': request_task.done() if request_task is not None else None,
        'current_request_done': current_task.done() if current_task is not None else None,
        'provider_task_done': provider_task.done(),
        'provider_loop_running': loop.is_running(),
        'provider_loop_closed': loop.is_closed(),
        'provider_registration_preserved': asyncio.get_event_loop() is loop,
        'provider_methods_restored': all(name not in vars(loop) for name in (
            'create_task', 'call_soon', 'call_at', 'call_soon_threadsafe', 'run_in_executor',
        )),
    }
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
    loop.call_soon_threadsafe(loop.stop)
    thread.join(5)
    if thread.is_alive():
        raise RuntimeError('provider thread did not stop')
    pending = asyncio.all_tasks(loop)
    for task in pending:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
    loop.close()

""".replace("__MARKER__", repr(str(marker)))
                results = self.run_worker(
                    directory,
                    source,
                    calls=[(name, ["test", {}, {}]) for name in names],
                )
                state = json.loads(marker.read_text(encoding="utf-8"))
                outputs = {
                    "warm": "old-request-started",
                    "move": "provider-thread-running",
                    "again": "replacement-loop",
                }
                self.assertEqual(
                    results,
                    [
                        {"type": "result", "data": {"output": outputs[name]}}
                        for name in names
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "old_flush_finished_before_provider_exit": "warm" in names,
                        "current_flush_finished_before_provider_exit": "again" in names,
                        "old_request_done": True if "warm" in names else None,
                        "current_request_done": True if "again" in names else None,
                        "provider_task_done": False,
                        "provider_loop_running": True,
                        "provider_loop_closed": False,
                        "provider_registration_preserved": True,
                        "provider_methods_restored": True,
                    },
                )

    def test_reports_a_stopped_loop_while_another_cleanup_depends_on_it(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "stopped-cross-loop.json"
            source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

root = Path(__MARKER__).parent
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
request_task = None
current_task = None
current_loop = None
old_flushed = None
thread = None
started = threading.Event()


async def provider_job():
    await asyncio.Event().wait()


provider_task = loop.create_task(provider_job())


async def old_request_job():
    try:
        await asyncio.Event().wait()
    finally:
        loop.call_soon(loop.stop)
        await asyncio.sleep(0.01)
        (root / 'old-flushed.txt').write_text('flushed')
        if current_loop is not None:
            current_loop.call_soon_threadsafe(old_flushed.set)


async def current_request_job():
    try:
        await asyncio.Event().wait()
    finally:
        (root / 'current-finalizing.txt').write_text('waiting')
        await old_flushed.wait()
        await asyncio.sleep(0.01)
        (root / 'current-flushed.txt').write_text('flushed')


async def warm(prompt, options, context):
    global request_task
    request_task = asyncio.create_task(old_request_job())
    await asyncio.sleep(0)
    return {'output': 'old-request-started'}


def move(prompt, options, context):
    global thread

    def drive():
        asyncio.set_event_loop(loop)
        loop.call_soon(started.set)
        loop.run_forever()

    thread = threading.Thread(target=drive, daemon=True)
    thread.start()
    if not started.wait(5):
        raise RuntimeError('provider loop did not start')
    return {'output': 'provider-thread-running'}


async def again(prompt, options, context):
    global current_task, current_loop, old_flushed
    current_loop = asyncio.get_running_loop()
    old_flushed = asyncio.Event()
    current_task = asyncio.create_task(current_request_job())
    await asyncio.sleep(0)
    return {'output': 'replacement-loop' if current_loop is not loop else 'borrowed-loop'}


@atexit.register
def observe_then_provider_cleanup():
    state = {
        'old_flush_finished_before_provider_exit': (root / 'old-flushed.txt').exists(),
        'current_flush_finished_before_provider_exit': (root / 'current-flushed.txt').exists(),
        'old_request_done': request_task.done() if request_task is not None else None,
        'current_request_done': current_task.done() if current_task is not None else None,
        'provider_task_done': provider_task.done(),
        'provider_loop_running': loop.is_running(),
        'provider_loop_closed': loop.is_closed(),
        'provider_registration_preserved': asyncio.get_event_loop() is loop,
        'provider_methods_restored': all(name not in vars(loop) for name in (
            'create_task', 'call_soon', 'call_at', 'call_soon_threadsafe', 'run_in_executor',
        )),
    }
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
    if loop.is_running():
        loop.call_soon_threadsafe(loop.stop)
    thread.join(5)
    if thread.is_alive():
        raise RuntimeError('provider thread did not stop')
    pending = asyncio.all_tasks(loop)
    for task in pending:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
    loop.close()

""".replace("__MARKER__", repr(str(marker)))
            script = directory / "provider.py"
            script.write_text(source, encoding="utf-8")
            commands = []
            responses = []
            for index, name in enumerate(("warm", "move", "again")):
                request = directory / f"request-{index}.json"
                response = directory / f"response-{index}.json"
                request.write_text(json.dumps(["test", {}, {}]), encoding="utf-8")
                commands.append(f"CALL|{name}|{request}|{response}\n")
                responses.append(response)
            environment = os.environ.copy()
            environment["PROMPTFOO_ENABLE_OTEL"] = "false"
            completed = subprocess.run(
                [
                    sys.executable,
                    str(Path(__file__).with_name("persistent_wrapper.py")),
                    str(script),
                    "warm",
                ],
                input="".join(commands) + "SHUTDOWN\n",
                capture_output=True,
                text=True,
                env=environment,
                check=False,
                timeout=20,
            )
            self.assertEqual(completed.returncode, 1, completed.stderr)
            self.assertEqual(completed.stdout.count("DONE|"), 3, completed.stdout)
            self.assertIn(
                "Provider event loop stopped before request cleanup completed",
                completed.stderr,
            )
            self.assertNotIn("Task was destroyed", completed.stderr)
            self.assertNotIn("was never awaited", completed.stderr)
            self.assertNotIn("Exception ignored in atexit", completed.stderr)
            self.assertEqual(
                [json.loads(path.read_text(encoding="utf-8")) for path in responses],
                [
                    {"type": "result", "data": {"output": "old-request-started"}},
                    {"type": "result", "data": {"output": "provider-thread-running"}},
                    {"type": "result", "data": {"output": "replacement-loop"}},
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))
            self.assertTrue(state["current_request_done"])
            self.assertFalse(state["provider_task_done"])
            self.assertFalse(state["provider_loop_running"])
            self.assertFalse(state["provider_loop_closed"])
            self.assertTrue(state["provider_registration_preserved"])

    def test_drains_request_work_on_running_borrowed_loops(self) -> None:
        for names in (("warm", "move", "again"), ("warm", "move"), ("move",)):
            with self.subTest(calls=names), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                marker = directory / "running-borrowed-loop.json"
                source = """
import asyncio
import atexit
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
request_task = None
thread = None
started = threading.Event()
flushed = False

async def provider_job():
    await asyncio.Event().wait()

provider_task = loop.create_task(provider_job())

async def request_job():
    global flushed
    try:
        await asyncio.Event().wait()
    finally:
        await asyncio.sleep(0)
        flushed = True

async def warm(prompt, options, context):
    global request_task
    request_task = asyncio.create_task(request_job())
    await asyncio.sleep(0)
    return {"output": "request-started"}

def move(prompt, options, context):
    global thread
    def drive():
        asyncio.set_event_loop(loop)
        loop.call_soon(started.set)
        loop.run_forever()
    thread = threading.Thread(target=drive, daemon=True)
    thread.start()
    if not started.wait(5):
        raise RuntimeError("provider loop did not start")
    return {"output": "provider-thread-running"}

async def again(prompt, options, context):
    await asyncio.sleep(0)
    return {"output": "replacement-loop" if asyncio.get_running_loop() is not loop else "borrowed-loop"}

@atexit.register
def observe_then_provider_cleanup():
    state = {
        "request_flushed": flushed,
        "request_done": request_task.done() if request_task is not None else None,
        "provider_task_pending": not provider_task.done(),
        "provider_loop_running": loop.is_running(),
        "provider_loop_open": not loop.is_closed(),
        "provider_registration_preserved": asyncio.get_event_loop() is loop,
    }
    loop.call_soon_threadsafe(loop.stop)
    thread.join(5)
    if thread.is_alive():
        raise RuntimeError("provider thread did not stop")
    pending = asyncio.all_tasks(loop)
    for task in pending:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
                results = self.run_worker(
                    directory,
                    source,
                    calls=[(name, ["test", {}, {}]) for name in names],
                )
                state = json.loads(marker.read_text(encoding="utf-8"))
                outputs = {
                    "warm": "request-started",
                    "move": "provider-thread-running",
                    "again": "replacement-loop",
                }
                self.assertEqual(
                    results,
                    [
                        {"type": "result", "data": {"output": outputs[name]}}
                        for name in names
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "request_flushed": "warm" in names,
                        "request_done": True if "warm" in names else None,
                        "provider_task_pending": True,
                        "provider_loop_running": True,
                        "provider_loop_open": True,
                        "provider_registration_preserved": True,
                    },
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

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_closes_request_generators_started_by_io_callbacks(self) -> None:
        for direction in ("reader", "writer"):
            for release_executor in (False, True):
                with self.subTest(
                    direction=direction, release_executor=release_executor
                ):
                    self.assert_io_generator_cleanup(direction, release_executor)

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_io_generator_ownership_after_callback_hooks_restore(
        self,
    ) -> None:
        for direction in ("reader", "writer"):
            with self.subTest(direction=direction):
                self.assert_io_generator_cleanup(direction, False, drop_later=True)

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_provider_io_generator_gc_finalization(self) -> None:
        for direction in ("reader", "writer"):
            with self.subTest(direction=direction):
                self.assert_io_generator_cleanup(direction, False, drop_provider=True)

    def assert_io_generator_cleanup(
        self,
        direction: str,
        release_executor: bool,
        *,
        drop_later: bool = False,
        drop_provider: bool = False,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "io-generators.json"
            source = (
                """
import asyncio
import atexit
import contextvars
import gc
import json
import socket
import sys
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.copy_context()
initial_hooks = sys.get_asyncgen_hooks()
left, right = socket.socketpair()
left.setblocking(False)
right.setblocking(False)
ready = asyncio.Event()
provider_release = asyncio.Event()
provider_flushed = asyncio.Event()
started = threading.Event()
released = threading.Event()
events = []
advanced = []
first_iterations = []
errors = []
payload = object()
failure = RuntimeError("expected I/O callback error")
watched_handle = None
arguments_preserved = False

async def stream(label):
    try:
        yield label
    finally:
        if label == "provider io" and __DROP_PROVIDER__:
            loop.call_soon(resolve_provider, 10, context=provider_context)
            await provider_release.wait()
        await asyncio.sleep(0)
        events.append(label + " flushed")
        if label == "request":
            released.set()
        elif label == "provider io":
            provider_flushed.set()

def resolve_provider(remaining):
    if remaining:
        loop.call_soon(resolve_provider, remaining - 1, context=provider_context)
    else:
        provider_release.set()

request_generator = stream("request")
provider_import_generator = stream("provider import")
provider_io_generator = stream("provider io")
labels = {
    id(request_generator): "request",
    id(provider_import_generator): "provider import",
    id(provider_io_generator): "provider io",
}
native_firstiter = loop._asyncgen_firstiter_hook
native_finalizer = loop._asyncgen_finalizer_hook
native_iteration = loop._run_once

def provider_iteration(*args, **kwargs):
    return native_iteration(*args, **kwargs)

def observe_firstiter(generator):
    first_iterations.append(labels.get(id(generator), "other"))
    native_firstiter(generator)

def observe_finalizer(generator):
    native_finalizer(generator)

loop._asyncgen_firstiter_hook = observe_firstiter
loop._asyncgen_finalizer_hook = observe_finalizer

async def prime_provider():
    await provider_import_generator.__anext__()
loop.run_until_complete(prime_provider())

def executor_job():
    started.set()
    released.wait()
    return "executor released"

def completed(task):
    advanced.append(task.result())
    if len(advanced) == 2:
        ready.set()

def advance_provider():
    return loop.create_task(provider_io_generator.__anext__())

def io_ready(argument):
    global arguments_preserved
    arguments_preserved = argument is payload
    if __DIRECTION__ == "reader":
        left.recv(1024)
    getattr(loop, "remove_" + __DIRECTION__)(left)
    # __anext__ calls the first-iteration hook before create_task can observe it.
    loop.create_task(request_generator.__anext__()).add_done_callback(completed)
    provider_context.run(advance_provider).add_done_callback(completed)
    if __DROP_LATER__:
        # A replacement made by provider code must survive observer restoration.
        loop._run_once = provider_iteration
    raise failure

def handle_error(owner, context):
    errors.append({
        "loop": owner is loop,
        "exception": context.get("exception") is failure,
        "handle": context.get("handle") is watched_handle,
    })
loop.set_exception_handler(handle_error)
executor_future = None

async def call_api(prompt, options, context):
    global watched_handle, executor_future
    if __RELEASE_EXECUTOR__:
        executor_future = loop.run_in_executor(None, executor_job)
        while not started.is_set():
            await asyncio.sleep(0)
    getattr(loop, "add_" + __DIRECTION__)(left, io_ready, payload)
    slot = 0 if __DIRECTION__ == "reader" else 1
    watched_handle = loop._selector.get_key(left).data[slot]
    if __DIRECTION__ == "reader":
        right.send(b"ready")
    await ready.wait()
    return {"output": sorted(advanced)}

def call_embedding_api(prompt, options):
    global request_generator
    # The callback's observer and sys hooks have already been restored. The
    # generator's cached finalizer must retain its original request ownership.
    request_generator = None
    gc.collect()
    return {"embedding": [1.0]}

async def call_classification_api(prompt, options):
    global provider_io_generator
    # Preserve native finalizer behavior when a request drops an unowned
    # generator first iterated by a provider-context I/O callback.
    await request_generator.aclose()
    provider_io_generator = None
    gc.collect()
    return {"classification": "provider released"}

@atexit.register
def finish():
    state = {
        "events_before_exit": list(events),
        "request_closed": request_generator is None or request_generator.ag_frame is None,
        "providers_open": [
            provider_import_generator.ag_frame is not None,
            provider_io_generator is not None and provider_io_generator.ag_frame is not None,
        ],
        "arguments_preserved": arguments_preserved,
        "errors": errors,
        "first_iterations": sorted(first_iterations),
        "methods_restored": (
            loop._run_once is provider_iteration if __DROP_LATER__
            else "_run_once" not in vars(loop)
        ),
        "provider_hooks_preserved": (
            loop._asyncgen_firstiter_hook is observe_firstiter
            and loop._asyncgen_finalizer_hook is observe_finalizer
        ),
        "hooks_restored": sys.get_asyncgen_hooks() == initial_hooks,
        "loop_open": not loop.is_closed(),
        "executor_result": executor_future.result() if executor_future else None,
    }
    try:
        # A provider still owns and may drive its loop during its exit hook.
        loop.run_until_complete(asyncio.sleep(0))
        if __DROP_PROVIDER__:
            loop.run_until_complete(provider_flushed.wait())
        remaining = [provider_import_generator]
        if provider_io_generator is not None:
            remaining.append(provider_io_generator)
        if request_generator is not None:
            remaining.append(request_generator)
        loop.run_until_complete(asyncio.gather(
            *(generator.aclose() for generator in remaining)
        ))
        state["events_after_exit"] = sorted(events)
        if executor_future is not None:
            loop.run_until_complete(loop.shutdown_default_executor())
    finally:
        left.close()
        right.close()
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__DIRECTION__", repr(direction))
                .replace("__RELEASE_EXECUTOR__", repr(release_executor))
                .replace("__MARKER__", repr(str(marker)))
                .replace("__DROP_LATER__", repr(drop_later))
                .replace("__DROP_PROVIDER__", repr(drop_provider))
            )
            calls = [("call_api", ["first", {}, {}])]
            if drop_later:
                calls.append(("call_embedding_api", ["second", {}]))
            elif drop_provider:
                calls.append(("call_classification_api", ["second", {}]))
            results = self.run_worker(directory, source, calls=calls)
            state = json.loads(marker.read_text(encoding="utf-8"))
        expected_results = [
            {"type": "result", "data": {"output": ["provider io", "request"]}}
        ]
        if drop_later:
            expected_results.append({"type": "result", "data": {"embedding": [1.0]}})
        elif drop_provider:
            expected_results.append(
                {"type": "result", "data": {"classification": "provider released"}}
            )
        self.assertEqual(
            results,
            expected_results,
        )
        self.assertEqual(
            state,
            {
                "events_before_exit": ["request flushed", "provider io flushed"]
                if drop_provider
                else ["request flushed"],
                "request_closed": True,
                "providers_open": [True, not drop_provider],
                "arguments_preserved": True,
                "errors": [{"loop": True, "exception": True, "handle": True}],
                "first_iterations": ["provider import", "provider io", "request"],
                "methods_restored": True,
                "provider_hooks_preserved": True,
                "hooks_restored": True,
                "loop_open": True,
                "executor_result": "executor released" if release_executor else None,
                "events_after_exit": [
                    "provider import flushed",
                    "provider io flushed",
                    "request flushed",
                ],
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_removes_request_io_watchers_before_provider_exit(self) -> None:
        for direction in ("reader", "writer"):
            for mode in (
                "request",
                "provider_replace",
                "provider_readd",
                "request_readd",
            ):
                with self.subTest(direction=direction, mode=mode):
                    self.assert_io_watcher_cleanup(direction, mode, False)

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_provider_io_method_replacements(self) -> None:
        for direction in ("reader", "writer"):
            with self.subTest(direction=direction):
                self.assert_io_watcher_cleanup(direction, "request", True)

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_unregisters_cancelled_request_io_watchers(self) -> None:
        for direction in ("reader", "writer"):
            for mode in ("cancel_before", "cancel_after"):
                with self.subTest(direction=direction, mode=mode):
                    self.assert_io_watcher_cleanup(direction, mode, False)

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_provider_transport_writers_after_request_backpressure(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "transport-write-backpressure.json"
            source = """
import asyncio
import atexit
import json
import socket
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_socket, provider_peer = socket.socketpair()
request_socket, request_peer = socket.socketpair()
for sock in (provider_socket, request_socket):
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
provider_peer.setblocking(False)
request_peer.setblocking(False)
provider_reader, provider_writer = loop.run_until_complete(
    asyncio.open_connection(sock=provider_socket)
)
request_writer = None
payload = b"x" * (1024 * 1024)

async def call_api(prompt, options, context):
    global request_writer
    request_reader, request_writer = await asyncio.open_connection(sock=request_socket)
    provider_writer.write(payload)
    request_writer.write(payload)
    return {
        "output": "buffered",
        "provider_backpressure": provider_writer.transport.get_write_buffer_size() > 0,
        "request_backpressure": request_writer.transport.get_write_buffer_size() > 0,
    }

def writer_registered(writer):
    fd = writer.transport.get_extra_info("socket").fileno()
    try:
        return loop._selector.get_key(fd).data[1] is not None
    except KeyError:
        return False

async def receive_provider_payload():
    received = bytearray()
    while len(received) < len(payload):
        received.extend(await loop.sock_recv(provider_peer, 65536))
    return bytes(received)

async def flush_provider():
    receiver = loop.create_task(receive_provider_payload())
    try:
        await asyncio.wait_for(provider_writer.drain(), 0.5)
        return await asyncio.wait_for(receiver, 0.5) == payload
    except asyncio.TimeoutError:
        return False
    finally:
        receiver.cancel()
        await asyncio.gather(receiver, return_exceptions=True)

@atexit.register
def cleanup():
    state = {
        "provider_writer_registered": writer_registered(provider_writer),
        "request_writer_registered": writer_registered(request_writer),
        "loop_open": not loop.is_closed(),
    }
    try:
        state["provider_payload_flushed"] = loop.run_until_complete(flush_provider())
    finally:
        provider_writer.transport.abort()
        request_writer.transport.abort()
        loop.run_until_complete(asyncio.gather(provider_writer.wait_closed(), request_writer.wait_closed()))
        provider_peer.close()
        request_peer.close()
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {
                        "output": "buffered",
                        "provider_backpressure": True,
                        "request_backpressure": True,
                    },
                }
            ],
        )
        self.assertEqual(
            state,
            {
                "provider_writer_registered": True,
                "request_writer_registered": False,
                "loop_open": True,
                "provider_payload_flushed": True,
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_provider_transport_readers_after_request_resumption(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "transport-resumption.json"
            source = """
import asyncio
import atexit
import json
import socket
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_socket, provider_peer = socket.socketpair()
request_socket, request_peer = socket.socketpair()
provider_children = []
request_reader = None
request_writer = None

async def provider_work():
    await asyncio.Future()

class ProviderProtocol(asyncio.StreamReaderProtocol):
    def data_received(self, data):
        if data == b"later":
            provider_children.append(loop.create_task(provider_work()))
        super().data_received(data)

async def initialize_provider():
    reader = asyncio.StreamReader(limit=1)
    protocol = ProviderProtocol(reader)
    transport, _ = await loop.create_connection(lambda: protocol, sock=provider_socket)
    writer = asyncio.StreamWriter(transport, protocol, reader, loop)
    provider_peer.send(b"buffer")
    while not reader._paused:
        await asyncio.sleep(0)
    return reader, writer

provider_reader, provider_writer = loop.run_until_complete(initialize_provider())
provider_transport = provider_writer.transport
provider_fd = provider_transport.get_extra_info("socket").fileno()

async def call_api(prompt, options, context):
    global request_reader, request_writer
    data = await provider_reader.readexactly(6)
    request_reader, request_writer = await asyncio.open_connection(sock=request_socket, limit=1)
    request_peer.send(b"buffer")
    while not request_reader._paused:
        await asyncio.sleep(0)
    return {"output": data.decode(), "request_paused": request_reader._paused}

async def call_embedding_api(prompt, options):
    data = await request_reader.readexactly(6)
    provider_peer.send(b"later")
    later = await provider_reader.readexactly(5)
    await asyncio.sleep(0)
    return {"embedding": [len(data), len(later)]}

def reader_registered(fd):
    try:
        return loop._selector.get_key(fd).data[0] is not None
    except KeyError:
        return False

@atexit.register
def cleanup():
    request_fd = request_writer.transport.get_extra_info("socket").fileno()
    state = {
        "provider_reader_registered": reader_registered(provider_fd),
        "request_reader_registered": reader_registered(request_fd),
        "provider_children_pending": len(provider_children) == 1 and not provider_children[0].done(),
        "provider_transport_identity": provider_reader._transport is provider_transport,
        "loop_open": not loop.is_closed(),
    }
    provider_peer.send(b"exit")
    try:
        state["exit_read"] = loop.run_until_complete(
            asyncio.wait_for(provider_reader.readexactly(4), 0.5)
        ).decode()
    except asyncio.TimeoutError:
        state["exit_read"] = "timed out"
    finally:
        for task in provider_children:
            task.cancel()
        loop.run_until_complete(asyncio.gather(*provider_children, return_exceptions=True))
        provider_writer.close()
        request_writer.close()
        loop.run_until_complete(asyncio.gather(provider_writer.wait_closed(), request_writer.wait_closed()))
        provider_peer.close()
        request_peer.close()
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(
                directory,
                source,
                calls=[
                    ("call_api", ["first", {}, {}]),
                    ("call_embedding_api", ["second", {}]),
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {"output": "buffer", "request_paused": True},
                },
                {"type": "result", "data": {"embedding": [6, 5]}},
            ],
        )
        self.assertEqual(
            state,
            {
                "provider_reader_registered": True,
                "request_reader_registered": False,
                "provider_children_pending": True,
                "provider_transport_identity": True,
                "loop_open": True,
                "exit_read": "exit",
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_tracks_io_watchers_in_factory_selected_eager_contexts(self) -> None:
        if not hasattr(asyncio, "eager_task_factory"):
            self.skipTest("Eager task execution requires Python 3.12")
        for direction in ("reader", "writer"):
            for mode in ("request", "provider_replace"):
                with self.subTest(direction=direction, mode=mode):
                    self.assert_io_watcher_cleanup(
                        direction, mode, False, factory_context=True
                    )

    def assert_io_watcher_cleanup(
        self,
        direction: str,
        mode: str,
        replace_method: bool,
        *,
        factory_context: bool = False,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "io-watchers.json"
            source = (
                """
import asyncio
import atexit
import contextvars
import json
import socket
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.copy_context()
left, right = socket.socketpair()
left.setblocking(False)
right.setblocking(False)
while True:
    try:
        left.send(b"x" * 65536)
    except BlockingIOError:
        break
events = []
async def provider_work():
    try:
        await asyncio.Future()
    finally:
        events.append("provider task cancelled")
provider_task = loop.create_task(provider_work())
loop.run_until_complete(asyncio.sleep(0))
direction = __DIRECTION__
opposite = "writer" if direction == "reader" else "reader"
slot = 0 if direction == "reader" else 1
add = getattr(loop, "add_" + direction)
remove = getattr(loop, "remove_" + direction)
private_name = "_add_" + direction
native_add = getattr(loop, private_name)
callback = provider_task.cancel
argument = ["request callback argument"]
observed = []
watched_handle = None

def observed_add(fd, cb, *args):
    global watched_handle
    handle = native_add(fd, cb, *args)
    if cb is callback:
        observed.append(fd is left and len(args) == 1 and args[0] is argument)
        watched_handle = handle
        if __MODE__ == "cancel_before":
            handle.cancel()
    return handle
setattr(loop, private_name, observed_add)

def provider_override(fd, cb, *args):
    return native_add(fd, cb, *args)

def provider_callback(label):
    events.append(label)
    getattr(loop, "remove_" + direction)(left.fileno())

def opposite_callback(label):
    events.append(label)
    getattr(loop, "remove_" + opposite)(left)

getattr(loop, "add_" + opposite)(left, opposite_callback, "provider opposite")
removed_result = None
invalid_error = None

async def call_api(prompt, options, context):
    global removed_result, invalid_error
    try:
        add(-1, callback)
    except Exception as error:
        invalid_error = type(error).__name__
    if __MODE__ == "request_readd":
        provider_context.run(add, left.fileno(), provider_callback, "provider old")
    result = add(left, callback, argument)
    if __MODE__ == "cancel_after":
        watched_handle.cancel()
    if __MODE__ == "provider_replace":
        provider_context.run(add, left.fileno(), provider_callback, "provider replacement")
    elif __MODE__ == "provider_readd":
        removed_result = remove(left.fileno())
        provider_context.run(add, left, provider_callback, "provider replacement")
    if __REPLACE_METHOD__:
        setattr(loop, private_name, provider_override)
    return {"output": "registered", "add_result": result}

factory_observed = {}
if __FACTORY_CONTEXT__:
    selected_context = contextvars.Context()
    request_coroutine = None
    previous_call_api = call_api

    def factory(task_loop, coroutine, **kwargs):
        selected = coroutine is request_coroutine
        if selected:
            factory_observed["no_caller_context"] = kwargs.get("context") is None
            kwargs["context"] = selected_context
            kwargs["eager_start"] = True
        task = asyncio.Task(coroutine, loop=task_loop, **kwargs)
        if selected:
            factory_observed["context_identity"] = task.get_context() is selected_context
            factory_observed["context_keys"] = sorted(variable.name for variable in selected_context)
        return task

    loop.set_task_factory(factory)

    async def call_api(prompt, options, context):
        global request_coroutine
        request_coroutine = previous_call_api(prompt, options, context)
        return await loop.create_task(request_coroutine)

@atexit.register
def finish():
    data = loop._selector.get_key(left).data
    state = {
        "request_direction_present": data[slot] is not None,
        "opposite_present": data[1 - slot] is not None,
        "provider_pending_before": not provider_task.done(),
        "arguments_preserved": observed,
        "invalid_error": invalid_error,
        "remove_result": removed_result,
        "method_preserved": getattr(loop, private_name) is (
            provider_override if __REPLACE_METHOD__ else observed_add
        ),
        "other_method_restored": "_add_" + opposite not in vars(loop),
        "loop_open": not loop.is_closed(),
        "factory": factory_observed,
    }
    state["cancelled_remove_result"] = (
        remove(left.fileno()) if __MODE__ in ("cancel_before", "cancel_after") else None
    )
    try:
        while True:
            try:
                right.recv(65536)
            except BlockingIOError:
                break
        right.send(b"ready")
        loop.run_until_complete(asyncio.sleep(0))
        state["provider_pending_after"] = not provider_task.done()
        state["events"] = sorted(events)
    finally:
        loop.remove_reader(left)
        loop.remove_writer(left)
        provider_task.cancel()
        loop.run_until_complete(asyncio.gather(provider_task, return_exceptions=True))
        left.close()
        right.close()
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
                .replace("__DIRECTION__", repr(direction))
                .replace("__MODE__", repr(mode))
                .replace("__REPLACE_METHOD__", repr(replace_method))
                .replace("__FACTORY_CONTEXT__", repr(factory_context))
            )
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "registered", "add_result": None}}],
        )
        replacement = mode in ("provider_replace", "provider_readd")
        self.assertEqual(
            state,
            {
                "request_direction_present": replacement,
                "opposite_present": True,
                "provider_pending_before": True,
                "provider_pending_after": True,
                "arguments_preserved": [True],
                "invalid_error": "ValueError",
                "remove_result": True if mode == "provider_readd" else None,
                "method_preserved": True,
                "other_method_restored": True,
                "loop_open": True,
                "factory": {
                    "no_caller_context": True,
                    "context_identity": True,
                    "context_keys": [],
                }
                if factory_context
                else {},
                "cancelled_remove_result": False
                if mode in ("cancel_before", "cancel_after")
                else None,
                "events": ["provider opposite", "provider replacement"]
                if replacement
                else ["provider opposite"],
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_keeps_watcher_shutdown_bookkeeping_linear(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "watcher-bookkeeping.json"
            source = """
import asyncio
import atexit
import contextvars
import json
import socket
import sys
import weakref
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.copy_context()
worker = sys.modules["__main__"]
visits = 0
created_late = False
exiting = False

class CountingRegistry(weakref.WeakKeyDictionary):
    def items(self):
        global visits
        for item in super().items():
            visits += 1
            yield item

worker._request_event_handles = CountingRegistry()
streams = [socket.socketpair() for _ in range(66)]
for pair in streams:
    for stream in pair:
        stream.setblocking(False)

provider_callback = lambda: None
loop.add_reader(streams[64][0], provider_callback)

async def add_late_reader():
    global created_late
    try:
        await asyncio.sleep(0)
    finally:
        loop.add_reader(streams[65][0], lambda: None)
        created_late = True

class Argument:
    def __del__(self):
        if not exiting:
            # Replace a watcher already in the pending FIFO with provider work.
            provider_context.run(loop.add_reader, streams[63][0], provider_callback)
            loop.create_task(add_late_reader())

async def call_api(prompt, options, context):
    loop.add_reader(streams[0][0], lambda argument: None, Argument())
    for left, _right in streams[1:64]:
        loop.add_reader(left, lambda: None)
    return {"output": prompt}

def registered(index):
    try:
        return loop._selector.get_key(streams[index][0]).data[0]
    except KeyError:
        return None

@atexit.register
def cleanup():
    global exiting
    exiting = True
    observed = {
        "registry_visits": visits,
        "request_watchers_removed": all(registered(index) is None for index in range(63)),
        "late_watcher_created": created_late,
        "late_watcher_removed": registered(65) is None,
        "provider_watchers_preserved": all(
            registered(index) is not None
            and registered(index)._callback is provider_callback
            for index in (63, 64)
        ),
        "loop_open": not loop.is_closed(),
    }
    for left, right in streams:
        loop.remove_reader(left)
        left.close()
        right.close()
    loop.close()
    Path(__MARKER__).write_text(json.dumps(observed), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            result = self.run_worker(directory, source, ["watchers"])
            observed = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(result, [{"type": "result", "data": {"output": "watchers"}}])
        # Count registry work instead of depending on machine-speed thresholds.
        self.assertLess(observed.pop("registry_visits"), 64 * 4)
        self.assertEqual(
            observed,
            {
                "request_watchers_removed": True,
                "late_watcher_created": True,
                "late_watcher_removed": True,
                "provider_watchers_preserved": True,
                "loop_open": True,
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_drains_argument_cleanup_before_removing_dependent_io_watchers(
        self,
    ) -> None:
        for release_kind in ("timer", "reader"):
            with self.subTest(release_kind=release_kind):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "io-cleanup-order.json"
                    source = """
import asyncio
import atexit
import json
import socket
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
waiting, sender = socket.socketpair()
discard, unused = socket.socketpair()
for stream in (waiting, sender, discard, unused):
    stream.setblocking(False)
ready = loop.create_future()
events = []
exiting = False

async def cleanup():
    try:
        await asyncio.sleep(0)
    finally:
        await ready
        events.append("cleanup finished")

class Argument:
    def __del__(self):
        if not exiting:
            loop.create_task(cleanup())
            sender.send(b"ready")

def became_readable():
    waiting.recv(65536)
    loop.remove_reader(waiting)
    ready.set_result(None)
    events.append("reader finished")

async def call_api(prompt, options, context):
    if __RELEASE_KIND__ == "timer":
        loop.call_later(1000, lambda value: None, Argument())
    else:
        loop.add_reader(discard, lambda value: None, Argument())
    loop.add_reader(waiting, became_readable)
    return {"output": "registered"}

@atexit.register
def finish():
    global exiting
    exiting = True
    state = {"events": list(events), "loop_open": not loop.is_closed()}
    try:
        loop.remove_reader(discard)
        loop.remove_reader(waiting)
        for stream in (waiting, sender, discard, unused):
            stream.close()
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker))).replace(
                        "__RELEASE_KIND__", repr(release_kind)
                    )
                    result = self.run_worker(directory, source, ["first"])
                    state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    result, [{"type": "result", "data": {"output": "registered"}}]
                )
                self.assertEqual(
                    state,
                    {
                        "events": ["reader finished", "cleanup finished"],
                        "loop_open": True,
                    },
                )

    @unittest.skipUnless(os.name == "posix", "requires a Unix selector loop")
    def test_preserves_unsupported_public_io_registration_errors(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            source = """
import asyncio

class ProviderLoop(asyncio.SelectorEventLoop):
    def add_reader(self, fd, callback, *args):
        raise NotImplementedError("provider reader unavailable")
    def add_writer(self, fd, callback, *args):
        raise NotImplementedError("provider writer unavailable")

loop = ProviderLoop()
asyncio.set_event_loop(loop)

async def call_api(prompt, options, context):
    errors = []
    for add in (loop.add_reader, loop.add_writer):
        try:
            add(-1, lambda: None)
        except Exception as error:
            errors.append([type(error).__name__, str(error)])
    return {"output": errors}
"""
            results = self.run_worker(Path(temp), source, ["first"])
        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {
                        "output": [
                            ["NotImplementedError", "provider reader unavailable"],
                            ["NotImplementedError", "provider writer unavailable"],
                        ]
                    },
                }
            ],
        )

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_removes_running_loop_signals_on_the_main_thread(self) -> None:
        import signal

        for names in (("warm", "move", "again"), ("warm", "move"), ("move",)):
            with self.subTest(calls=names), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                source = """
import asyncio
import __main__ as worker
import signal
import atexit
import json
import threading
from pathlib import Path

root = Path(__DIRECTORY__)
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
request_task = None
current_task = None
signal_removed = threading.Event()
thread = None
started = threading.Event()
request_signal = signal.SIGUSR1
provider_signal = signal.SIGUSR2
removed = []
loop.add_signal_handler(provider_signal, lambda: None)
original_remove = loop.remove_signal_handler

def observe_remove(sig):
    removed.append({
        "signal": int(sig),
        "on_main_thread": threading.current_thread() is threading.main_thread(),
        "request_scope": worker._request_scope.get(),
    })
    result = original_remove(sig)
    if sig == request_signal:
        signal_removed.set()
    return result

loop.remove_signal_handler = observe_remove


async def provider_job():
    await asyncio.Event().wait()

provider_task = loop.create_task(provider_job())

async def request_job():
    try:
        await asyncio.Event().wait()
    finally:
        await asyncio.sleep(0.01)
        (root / 'request-flushed.txt').write_text('flushed')

async def warm(prompt, options, context):
    global request_task
    loop.add_signal_handler(request_signal, lambda: None)
    request_task = asyncio.create_task(request_job())
    await asyncio.sleep(0)
    return {'output': 'request-started'}

def move(prompt, options, context):
    global thread
    def drive():
        asyncio.set_event_loop(loop)
        loop.call_soon(started.set)
        loop.run_forever()
    thread = threading.Thread(target=drive, daemon=True)
    thread.start()
    if not started.wait(5):
        raise RuntimeError('provider loop did not start')
    return {'output': 'provider-thread-running'}

async def current_request_job():
    try:
        await asyncio.Event().wait()
    finally:
        while not signal_removed.is_set():
            await asyncio.sleep(0.001)
        (root / 'signal-dependent-flushed.txt').write_text('flushed')

async def again(prompt, options, context):
    global current_task
    current_task = asyncio.create_task(current_request_job())
    await asyncio.sleep(0)
    return {'output': 'replacement-loop' if asyncio.get_running_loop() is not loop else 'borrowed-loop'}

@atexit.register
def observe_then_provider_cleanup():
    state = {
        'request_flush_finished_before_provider_exit': (root / 'request-flushed.txt').exists(),
        'request_done': request_task.done() if request_task is not None else None,
        'current_done': current_task.done() if current_task is not None else None,
        'current_signal_dependency_flushed': (root / 'signal-dependent-flushed.txt').exists(),
        'request_signal_registered': request_signal in loop._signal_handlers,
        'request_os_handler_restored': signal.getsignal(request_signal) == signal.SIG_DFL,
        'provider_signal_registered': provider_signal in loop._signal_handlers,
        'provider_os_handler_retained': signal.getsignal(provider_signal) != signal.SIG_DFL,
        'provider_remove_method_preserved': loop.remove_signal_handler is observe_remove,
        'removals': removed.copy(),
        'provider_task_done': provider_task.done(),
        'provider_loop_running': loop.is_running(),
        'provider_loop_closed': loop.is_closed(),
        'provider_registration_preserved': asyncio.get_event_loop() is loop,
    }
    (root / 'exit-observation.json').write_text(json.dumps(state))
    loop.call_soon_threadsafe(loop.stop)
    thread.join(5)
    if thread.is_alive():
        raise RuntimeError('provider thread did not stop')
    pending = asyncio.all_tasks(loop)
    for task in pending:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
    loop.close()
""".replace("__DIRECTORY__", repr(str(directory)))
                results = self.run_worker(
                    directory,
                    source,
                    calls=[(name, ["test", {}, {}]) for name in names],
                )
                state = json.loads((directory / "exit-observation.json").read_text())
            outputs = {
                "warm": "request-started",
                "move": "provider-thread-running",
                "again": "replacement-loop",
            }
            self.assertEqual(
                results,
                [
                    {"type": "result", "data": {"output": outputs[name]}}
                    for name in names
                ],
            )
            self.assertEqual(
                state,
                {
                    "request_flush_finished_before_provider_exit": "warm" in names,
                    "request_done": True if "warm" in names else None,
                    "current_done": True if "again" in names else None,
                    "current_signal_dependency_flushed": "again" in names,
                    "request_signal_registered": False,
                    "request_os_handler_restored": True,
                    "provider_signal_registered": True,
                    "provider_os_handler_retained": True,
                    "provider_remove_method_preserved": True,
                    "removals": [
                        {
                            "signal": int(signal.SIGUSR1),
                            "on_main_thread": True,
                            "request_scope": True,
                        }
                    ]
                    if "warm" in names
                    else [],
                    "provider_task_done": False,
                    "provider_loop_running": True,
                    "provider_loop_closed": False,
                    "provider_registration_preserved": True,
                },
            )

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_tracks_public_signals_in_factory_selected_eager_contexts(self) -> None:
        if not hasattr(asyncio, "eager_task_factory"):
            self.skipTest("Eager task execution requires Python 3.12")
        for replace_public in (False, True):
            with (
                self.subTest(replace_public=replace_public),
                tempfile.TemporaryDirectory() as temp,
            ):
                directory = Path(temp)
                marker = directory / "public-eager-signals.json"
                source = """
import asyncio
import atexit
import contextvars
import json
import os
import signal
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
selected_context = contextvars.Context()
provider_context = contextvars.Context()
events = []
request_coroutine = None
request_parent = None
provider_handle = None
request_result = None
provider_result = None
observed_arguments = []


async def provider_work():
    try:
        await asyncio.Future()
    finally:
        events.append('provider cancelled')


provider_task = loop.create_task(provider_work())
request_callback = provider_task.cancel
request_argument = ['request argument']
provider_argument = ['provider argument']
native_add = loop.add_signal_handler
native_remove = loop.remove_signal_handler


def provider_callback(argument):
    events.append('provider callback' if argument is provider_argument else 'wrong argument')


def observed_add(sig, callback, *args, **kwargs):
    if callback is request_callback:
        observed_arguments.append(
            sig == signal.SIGWINCH and len(args) == 1 and args[0] is request_argument and not kwargs
        )
    elif callback is provider_callback:
        observed_arguments.append(
            sig == signal.SIGUSR2 and len(args) == 1 and args[0] is provider_argument and not kwargs
        )
    return native_add(sig, callback, *args, **kwargs)


def provider_override(*args, **kwargs):
    return native_add(*args, **kwargs)


loop.add_signal_handler = observed_add


def factory(task_loop, coroutine, **kwargs):
    if coroutine is request_coroutine:
        kwargs['context'] = selected_context
        kwargs['eager_start'] = True
    return asyncio.Task(coroutine, loop=task_loop, **kwargs)


loop.set_task_factory(factory)


async def background():
    global provider_handle, request_result, provider_result
    request_result = loop.add_signal_handler(signal.SIGWINCH, request_callback, request_argument)
    provider_result = provider_context.run(
        loop.add_signal_handler, signal.SIGUSR2, provider_callback, provider_argument,
    )
    provider_handle = loop._signal_handlers[signal.SIGUSR2]
    if __REPLACE_PUBLIC__:
        loop.add_signal_handler = provider_override
    await asyncio.Future()


async def call_api(prompt, options, context):
    global request_coroutine, request_parent
    request_coroutine = background()
    request_parent = loop.create_task(request_coroutine)
    await asyncio.sleep(0)
    return {'output': prompt, 'request_result': request_result, 'provider_result': provider_result}


async def drive():
    for _ in range(8):
        await asyncio.sleep(0)


@atexit.register
def cleanup():
    state = {
        'request_parent_done': request_parent.done(),
        'request_signal_registered': signal.SIGWINCH in loop._signal_handlers,
        'provider_signal_preserved': loop._signal_handlers.get(signal.SIGUSR2) is provider_handle,
        'provider_pending_before': not provider_task.done(),
        'selected_context_identity': request_parent.get_context() is selected_context,
        'selected_context_keys': sorted(variable.name for variable in selected_context),
        'provider_context_keys': sorted(variable.name for variable in provider_context),
        'factory_preserved': loop.get_task_factory() is factory,
        'arguments_preserved': observed_arguments,
        'public_method_preserved': loop.add_signal_handler is (
            provider_override if __REPLACE_PUBLIC__ else observed_add
        ),
        'queue_method_restored': '_add_callback_signalsafe' not in vars(loop),
        'loop_open': not loop.is_closed(),
    }
    try:
        os.kill(os.getpid(), signal.SIGWINCH)
        loop._add_callback_signalsafe(provider_handle)
        loop.run_until_complete(drive())
        state['provider_pending_after'] = not provider_task.done()
        state['events'] = sorted(events)
    finally:
        native_remove(signal.SIGWINCH)
        native_remove(signal.SIGUSR2)
        provider_task.cancel()
        loop.run_until_complete(asyncio.gather(provider_task, return_exceptions=True))
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding='utf-8')

""".replace("__MARKER__", repr(str(marker))).replace(
                    "__REPLACE_PUBLIC__", repr(replace_public)
                )
                results = self.run_worker(directory, source, ["first"])
                state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results,
                    [
                        {
                            "type": "result",
                            "data": {
                                "output": "first",
                                "request_result": None,
                                "provider_result": None,
                            },
                        }
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "request_parent_done": True,
                        "request_signal_registered": False,
                        "provider_signal_preserved": True,
                        "provider_pending_before": True,
                        "provider_pending_after": True,
                        "selected_context_identity": True,
                        "selected_context_keys": [],
                        "provider_context_keys": [],
                        "factory_preserved": True,
                        "arguments_preserved": [True, True],
                        "public_method_preserved": True,
                        "queue_method_restored": True,
                        "loop_open": True,
                        "events": ["provider callback"],
                    },
                )

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_removes_request_signal_handlers_before_provider_exit(self) -> None:
        for mode in (
            "request",
            "cached_request",
            "provider_replace",
            "provider_readd",
            "request_readd",
        ):
            with self.subTest(mode=mode):
                self.assert_signal_handler_cleanup(mode, False)

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_unregisters_cancelled_request_signal_handlers(self) -> None:
        for mode in ("cancel_before", "cancel_after"):
            with self.subTest(mode=mode):
                self.assert_signal_handler_cleanup(mode, False)

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_preserves_provider_signal_method_replacements(self) -> None:
        self.assert_signal_handler_cleanup("request", True)

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_discards_queued_request_signal_handles_after_provider_replacement(
        self,
    ) -> None:
        for mode in ("queued_request", "queued_cached"):
            with self.subTest(mode=mode):
                self.assert_signal_handler_cleanup(mode, False)

    def assert_signal_handler_cleanup(self, mode: str, replace_method: bool) -> None:
        self.maxDiff = None
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "signal-handlers.json"
            source = (
                """
import asyncio
import atexit
import contextvars
import json
import os
import signal
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.copy_context()
events = []
async def provider_work():
    try:
        await asyncio.Future()
    finally:
        events.append("provider task cancelled")
provider_task = loop.create_task(provider_work())
loop.run_until_complete(asyncio.sleep(0))
native_add = loop.add_signal_handler
native_remove = loop.remove_signal_handler
native_queue = loop._add_callback_signalsafe
native_run_once = loop._run_once
request_callback = provider_task.cancel
argument = ["request signal argument"]
observed = []
armed = False
remove_result = None

def observed_add(sig, callback, *args):
    result = native_add(sig, callback, *args)
    if callback is request_callback:
        observed.append(sig == signal.SIGWINCH and len(args) == 1 and args[0] is argument)
        handle = loop._signal_handlers[sig]
        observed.append(handle._callback is callback and handle._args[0] is argument)
        if __MODE__ == "cancel_before":
            handle.cancel()
    return result
loop.add_signal_handler = observed_add
cached_add = loop.add_signal_handler

def provider_callback(label):
    events.append(label)

def provider_queue(handle):
    return native_queue(handle)

def run_once():
    global armed
    if armed:
        armed = False
        # Deliver only to this worker, then exercise the native dispatch path
        # before cleanup runs so the old Handle is deterministically queued.
        os.kill(os.getpid(), signal.SIGWINCH)
        loop._read_from_self()
        provider_context.run(
            loop.add_signal_handler, signal.SIGWINCH,
            provider_callback, "provider replacement",
        )
    return native_run_once()
loop._run_once = run_once
native_add(signal.SIGURG, provider_callback, "provider import")

async def call_api(prompt, options, context):
    global remove_result
    if __MODE__ == "request_readd":
        provider_context.run(
            loop.add_signal_handler, signal.SIGWINCH,
            provider_callback, "provider old",
        )
    add = cached_add if __MODE__ in ("cached_request", "queued_cached") else loop.add_signal_handler
    result = add(signal.SIGWINCH, request_callback, argument)
    if __MODE__ == "cancel_after":
        loop._signal_handlers[signal.SIGWINCH].cancel()
    if __MODE__ in ("provider_replace", "provider_readd"):
        if __MODE__ == "provider_readd":
            remove_result = native_remove(signal.SIGWINCH)
        provider_context.run(
            loop.add_signal_handler, signal.SIGWINCH,
            provider_callback, "provider replacement",
        )
    if __REPLACE_METHOD__:
        loop._add_callback_signalsafe = provider_queue
    return {"output": "registered", "add_result": result}

def arm():
    global armed
    armed = True
    return "armed"

async def drive():
    for _ in range(8):
        await asyncio.sleep(0)

@atexit.register
def finish():
    state = {
        "request_registration_present": signal.SIGWINCH in loop._signal_handlers,
        "provider_registration_present": signal.SIGURG in loop._signal_handlers,
        "provider_pending_before": not provider_task.done(),
        "arguments_preserved": observed,
        "remove_result": remove_result,
        "public_method_preserved": loop.add_signal_handler is observed_add,
        "queue_method_preserved": (
            loop._add_callback_signalsafe is provider_queue if __REPLACE_METHOD__
            else "_add_callback_signalsafe" not in vars(loop)
        ),
        "loop_open": not loop.is_closed(),
    }
    state["cancelled_remove_result"] = (
        native_remove(signal.SIGWINCH)
        if __MODE__ in ("cancel_before", "cancel_after") else None
    )
    try:
        os.kill(os.getpid(), signal.SIGWINCH)
        os.kill(os.getpid(), signal.SIGURG)
        loop.run_until_complete(drive())
        state["provider_pending_after"] = not provider_task.done()
        state["events"] = sorted(events)
    finally:
        native_remove(signal.SIGWINCH)
        native_remove(signal.SIGURG)
        provider_task.cancel()
        loop.run_until_complete(asyncio.gather(provider_task, return_exceptions=True))
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
                .replace("__MODE__", repr(mode))
                .replace("__REPLACE_METHOD__", repr(replace_method))
            )
            calls = [("call_api", ["first", {}, {}])]
            if mode.startswith("queued_"):
                calls.append(("arm", []))
            results = self.run_worker(directory, source, calls=calls)
            state = json.loads(marker.read_text(encoding="utf-8"))
        expected = [
            {"type": "result", "data": {"output": "registered", "add_result": None}}
        ]
        if mode.startswith("queued_"):
            expected.append({"type": "result", "data": "armed"})
        self.assertEqual(results, expected)
        replacement = mode in (
            "provider_replace",
            "provider_readd",
            "queued_request",
            "queued_cached",
        )
        self.assertEqual(
            state,
            {
                "request_registration_present": replacement,
                "provider_registration_present": True,
                "provider_pending_before": True,
                "provider_pending_after": True,
                "arguments_preserved": [True, True],
                "remove_result": True if mode == "provider_readd" else None,
                "public_method_preserved": True,
                "queue_method_preserved": True,
                "loop_open": True,
                "cancelled_remove_result": False
                if mode in ("cancel_before", "cancel_after")
                else None,
                "events": ["provider import", "provider replacement"]
                if replacement
                else ["provider import"],
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_drains_signal_argument_cleanup_before_dependent_io_watchers(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "signal-cleanup-order.json"
            source = """
import asyncio
import atexit
import json
import signal
import socket
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
waiting, sender = socket.socketpair()
waiting.setblocking(False)
sender.setblocking(False)
ready = loop.create_future()
events = []
exiting = False

async def cleanup():
    try:
        await asyncio.sleep(0)
    finally:
        await ready
        events.append("cleanup finished")

class Argument:
    def __del__(self):
        if not exiting:
            loop.create_task(cleanup())
            sender.send(b"ready")

def became_readable():
    waiting.recv(65536)
    loop.remove_reader(waiting)
    ready.set_result(None)
    events.append("reader finished")

async def call_api(prompt, options, context):
    loop.add_signal_handler(signal.SIGWINCH, lambda value: None, Argument())
    loop.add_reader(waiting, became_readable)
    return {"output": "registered"}

@atexit.register
def finish():
    global exiting
    exiting = True
    state = {"events": list(events), "loop_open": not loop.is_closed()}
    try:
        loop.remove_signal_handler(signal.SIGWINCH)
        loop.remove_reader(waiting)
        waiting.close()
        sender.close()
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(
            results, [{"type": "result", "data": {"output": "registered"}}]
        )
        self.assertEqual(
            state,
            {
                "events": ["reader finished", "cleanup finished"],
                "loop_open": True,
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_preserves_native_signal_registration_errors(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            source = """
import asyncio
import signal
import threading

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
async def coroutine_callback():
    return None

def registration_errors():
    errors = []
    for sig, callback in (
        (0, lambda: None),
        ("invalid", lambda: None),
        (signal.SIGKILL, lambda: None),
        (signal.SIGWINCH, coroutine_callback),
    ):
        try:
            loop.add_signal_handler(sig, callback)
        except Exception as error:
            errors.append([type(error).__name__, str(error)])
    def in_thread():
        try:
            loop.add_signal_handler(signal.SIGWINCH, lambda: None)
        except Exception as error:
            errors.append([type(error).__name__, str(error)])
    thread = threading.Thread(target=in_thread)
    thread.start()
    thread.join()
    return errors

expected = registration_errors()
async def call_api(prompt, options, context):
    return {"output": registration_errors(), "expected": expected}
"""
            results = self.run_worker(Path(temp), source, ["first"])
        data = results[0]["data"]
        self.assertEqual(data["output"], data["expected"])
        self.assertEqual(
            [error[0] for error in data["output"]],
            ["ValueError", "TypeError", "RuntimeError", "TypeError", "RuntimeError"],
        )

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_drains_io_argument_cleanup_before_dependent_signal_handlers(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "io-signal-cleanup-order.json"
            source = """
import asyncio
import atexit
import json
import os
import signal
import socket
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
waiting, unused = socket.socketpair()
waiting.setblocking(False)
unused.setblocking(False)
ready = loop.create_future()
events = []
exiting = False

async def cleanup():
    try:
        await asyncio.sleep(0)
    finally:
        await ready
        events.append("cleanup finished")

class Argument:
    def __del__(self):
        if not exiting:
            loop.create_task(cleanup())
            os.kill(os.getpid(), signal.SIGWINCH)

def received_signal():
    loop.remove_signal_handler(signal.SIGWINCH)
    ready.set_result(None)
    events.append("signal finished")

async def call_api(prompt, options, context):
    loop.add_reader(waiting, lambda value: None, Argument())
    loop.add_signal_handler(signal.SIGWINCH, received_signal)
    return {"output": "registered"}

@atexit.register
def finish():
    global exiting
    exiting = True
    state = {"events": list(events), "loop_open": not loop.is_closed()}
    try:
        loop.remove_signal_handler(signal.SIGWINCH)
        loop.remove_reader(waiting)
        waiting.close()
        unused.close()
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual(
            results, [{"type": "result", "data": {"output": "registered"}}]
        )
        self.assertEqual(
            state,
            {
                "events": ["signal finished", "cleanup finished"],
                "loop_open": True,
            },
        )

    @unittest.skipUnless(os.name == "posix", "requires Unix signal handlers")
    def test_preserves_unsupported_signal_registration_errors(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            source = """
import asyncio
import signal

class ProviderLoop(asyncio.SelectorEventLoop):
    def add_signal_handler(self, sig, callback, *args):
        raise NotImplementedError("provider signals unavailable")

loop = ProviderLoop()
asyncio.set_event_loop(loop)
async def call_api(prompt, options, context):
    try:
        loop.add_signal_handler(signal.SIGWINCH, lambda: None)
    except Exception as error:
        return {"output": [type(error).__name__, str(error)]}
"""
            results = self.run_worker(Path(temp), source, ["first"])
        self.assertEqual(
            results,
            [
                {
                    "type": "result",
                    "data": {
                        "output": [
                            "NotImplementedError",
                            "provider signals unavailable",
                        ]
                    },
                }
            ],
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

    def test_callback_registration_allows_cyclic_generator_gc_reentry(self) -> None:
        for cyclic in (False, True):
            with self.subTest(cyclic=cyclic), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                marker = directory / "cyclic-generator-cleanup.json"
                source = """
import asyncio
import atexit
import gc
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
thresholds = gc.get_threshold()
closed = []
callbacks = []
provider_events = []

async def provider_work():
    try:
        await asyncio.Future()
    finally:
        provider_events.append("task")

async def provider_values():
    try:
        yield "provider"
    finally:
        await asyncio.sleep(0)
        provider_events.append("generator")

provider_task = loop.create_task(provider_work())
provider_generator = provider_values()
assert loop.run_until_complete(provider_generator.__anext__()) == "provider"

async def values(cycle, index):
    try:
        yield index
    finally:
        await asyncio.sleep(0)
        closed.append(index)

async def call_api(prompt, options, context):
    assert gc.isenabled()
    for index in range(1000):
        cycle = []
        generator = values(cycle, index)
        if __CYCLIC__:
            cycle.append(generator)
        assert await generator.__anext__() == index
        del generator, cycle
        loop.call_soon(callbacks.append, index)
    return {
        "output": "scheduled",
        "gc_enabled": gc.isenabled(),
        "thresholds_unchanged": gc.get_threshold() == thresholds,
    }

@atexit.register
def finish():
    state = {
        "flushed_all": sorted(closed) == list(range(1000)),
        "callbacks_ran": callbacks == list(range(1000)),
        "provider_pending": not provider_task.done(),
        "provider_generator_open": provider_generator.ag_frame is not None,
        "provider_events_before_exit": list(provider_events),
        "gc_enabled": gc.isenabled(),
        "thresholds_unchanged": gc.get_threshold() == thresholds,
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_task.cancel()
        loop.run_until_complete(asyncio.gather(provider_task, return_exceptions=True))
        loop.run_until_complete(provider_generator.aclose())
        state["provider_events_after_exit"] = sorted(provider_events)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker))).replace("__CYCLIC__", repr(cyclic))
                results = self.run_worker(directory, source, ["first"])
                state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results,
                    [
                        {
                            "type": "result",
                            "data": {
                                "output": "scheduled",
                                "gc_enabled": True,
                                "thresholds_unchanged": True,
                            },
                        }
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "flushed_all": True,
                        "callbacks_ran": True,
                        "provider_pending": True,
                        "provider_generator_open": True,
                        "provider_events_before_exit": [],
                        "provider_events_after_exit": ["generator", "task"],
                        "gc_enabled": True,
                        "thresholds_unchanged": True,
                        "loop_open": True,
                    },
                )

    def test_callback_snapshots_allow_generator_finalizer_reentry(self) -> None:
        for iteration in ("items", "keys"):
            with (
                self.subTest(iteration=iteration),
                tempfile.TemporaryDirectory() as temp,
            ):
                directory = Path(temp)
                marker = directory / "reentrant-snapshot.json"
                source = """
import __main__ as worker
import asyncio
import atexit
import gc
import json
import weakref
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
timers = []
observed = {}
post = None

class Argument:
    def __del__(self):
        post(lambda: None)
        observed["argument_finalizer_posted"] = True

class ReentrantRegistry(weakref.WeakKeyDictionary):
    armed = False
    triggered = False

    def iterate(self, original, selected):
        for value in original:
            yield value
            if selected and self.armed and not self.triggered:
                self.triggered = True
                # Collect a real suspended generator while the actual weak-dict
                # iterator is paused, exercising same-thread native scheduling.
                if __ITERATION__ == "items":
                    cycle = []
                    generator = values(cycle)
                    cycle.append(generator)
                    try:
                        generator.__anext__().send(None)
                    except StopIteration as result:
                        assert result.value == "ready"
                    del generator, cycle
                else:
                    argument = Argument()
                    argument.cycle = argument
                    del argument
                gc.collect()
                observed["collector_returned"] = True

    def items(self):
        return self.iterate(super().items(), __ITERATION__ == "items")

    def __iter__(self):
        return self.iterate(super().__iter__(), __ITERATION__ == "keys")

worker._request_callbacks = ReentrantRegistry()
provider_timer = loop.call_later(10000, lambda: None)

async def values(cycle):
    try:
        yield "ready"
    finally:
        await asyncio.sleep(0)
        observed["generator_flushed"] = True

async def call_api(prompt, options, context):
    global post
    timers.extend(loop.call_later(3600, lambda: None) for _ in range(3))
    # A provider can retain the wrapped scheduler even after the temporary
    # public method override is restored before the keys snapshot.
    post = loop.call_soon_threadsafe
    worker._request_callbacks.armed = True
    return {"output": "ready"}

@atexit.register
def finish():
    observed["snapshot_triggered"] = worker._request_callbacks.triggered
    observed["request_timers_cancelled"] = all(timer.cancelled() for timer in timers)
    observed["provider_timer_preserved"] = not provider_timer.cancelled()
    observed["loop_open"] = not loop.is_closed()
    before_fallback = dict(observed)
    try:
        provider_timer.cancel()
        loop.run_until_complete(loop.shutdown_asyncgens())
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(before_fallback), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker))).replace("__ITERATION__", repr(iteration))
                results = self.run_worker(directory, source, ["first"])
                state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results, [{"type": "result", "data": {"output": "ready"}}]
                )
                self.assertEqual(
                    state,
                    {
                        "collector_returned": True,
                        "snapshot_triggered": True,
                        "request_timers_cancelled": True,
                        "provider_timer_preserved": True,
                        "loop_open": True,
                    }
                    | {
                        "generator_flushed"
                        if iteration == "items"
                        else "argument_finalizer_posted": True
                    },
                )

    def test_retires_cancelled_generator_submission_handles(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "cancelled-generator-submission.json"
            source = """
import asyncio
import atexit
import gc
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
original_post = loop.call_soon_threadsafe
submissions = []
pending_closures = []
events = []
capture = False
background_task = None

def observe_post(callback, *args, **kwargs):
    handle = original_post(callback, *args, **kwargs)
    if capture:
        submissions.append(handle)
        pending_closures.append(args[0])
    return handle

loop.call_soon_threadsafe = observe_post

async def values(cycle):
    yield "ready"

async def background():
    global capture
    try:
        await asyncio.Future()
    finally:
        # Native GC submits a real aclose callback while this request task's
        # cancellation is draining. Retain its public Handle after cancelling it.
        cycle = []
        generator = values(cycle)
        cycle.append(generator)
        assert await generator.__anext__() == "ready"
        del generator, cycle
        capture = True
        try:
            gc.collect()
        finally:
            capture = False
        assert len(submissions) == 1
        # The provider owns disposal of the awaitable it chooses not to submit.
        # Keep the cancelled Handle alive without abandoning an unawaited aclose.
        pending_closures.pop().close()
        submissions[0].cancel()
        events.append("task finalized")

async def call_api(prompt, options, context):
    global background_task
    background_task = loop.create_task(background())
    await asyncio.sleep(0)
    return {"output": "ready"}

@atexit.register
def finish():
    state = {
        "events": events,
        "submissions": len(submissions),
        "submission_cancelled": submissions[0].cancelled(),
        "task_cancelled": background_task.cancelled(),
        "provider_method_preserved": loop.call_soon_threadsafe is observe_post,
        "loop_open": not loop.is_closed(),
    }
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))
            self.assertEqual(results, [{"type": "result", "data": {"output": "ready"}}])
            self.assertEqual(
                state,
                {
                    "events": ["task finalized"],
                    "submissions": 1,
                    "submission_cancelled": True,
                    "task_cancelled": True,
                    "provider_method_preserved": True,
                    "loop_open": True,
                },
            )

    def test_shared_deadline_timers_keep_linear_callback_bookkeeping(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "shared-deadline-timers.json"
            source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_timer = loop.call_later(3600, lambda: None)
request_timers = []
comparisons = 0
original_equal = asyncio.TimerHandle.__eq__

def count_comparisons(left, right):
    global comparisons
    comparisons += 1
    return original_equal(left, right)

asyncio.TimerHandle.__eq__ = count_comparisons

async def call_api(prompt, options, context):
    global comparisons
    deadline = loop.time() + 3600
    comparisons = 0
    for index in range(256):
        request_timers.append(loop.call_at(deadline, lambda: None))
    observed = comparisons
    # Cancelling handles changes their value equality, but not their ownership.
    for handle in request_timers[::2]:
        handle.cancel()
    return {"output": prompt, "comparisons": observed}

def cleanup():
    observed = {
        "request_timers_cancelled": all(handle.cancelled() for handle in request_timers),
        "provider_timer_preserved": not provider_timer.cancelled(),
        "scheduler_restored": "call_at" not in vars(loop),
    }
    asyncio.TimerHandle.__eq__ = original_equal
    loop.close()
    Path(__MARKER__).write_text(json.dumps(observed), encoding="utf-8")

atexit.register(cleanup)
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["timers"])
            observed = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(results[0]["data"]["output"], "timers")
        # Measure comparison work rather than imposing a machine-speed threshold.
        self.assertLess(results[0]["data"]["comparisons"], 256 * 4)
        self.assertEqual(
            observed,
            {
                "request_timers_cancelled": True,
                "provider_timer_preserved": True,
                "scheduler_restored": True,
            },
        )

    @unittest.skipUnless(
        hasattr(asyncio.events, "_ThreadSafeHandle"),
        "Native threadsafe handle locking is unavailable",
    )
    def test_threadsafe_callback_execution_does_not_invert_handle_locks(self) -> None:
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
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
native_handle = asyncio.events._ThreadSafeHandle
execution_started = threading.Event()
inspection_started = threading.Event()
producer_done = threading.Event()
producer = None
selected = False
observed = {}
provider_timer = loop.call_later(3600, lambda: None)

class ControlledHandle(native_handle):
    def __init__(self, *args, **kwargs):
        global selected
        super().__init__(*args, **kwargs)
        self.controlled = threading.current_thread() is producer and not selected
        if self.controlled:
            selected = True

    def cancelled(self):
        if self.controlled and threading.current_thread() is producer:
            assert execution_started.wait(5), "the loop did not start the callback"
            inspection_started.set()
        return super().cancelled()

    def _run(self):
        if not self.controlled:
            return super()._run()
        # Native _ThreadSafeHandle also holds this lock around the callback.
        # Force the producer's cancellation check to overlap that execution.
        with self._lock:
            execution_started.set()
            assert inspection_started.wait(5), "the producer did not inspect the handle"
            return super()._run()

asyncio.events._ThreadSafeHandle = ControlledHandle

async def call_api(prompt, options, context):
    global producer
    completed = asyncio.Event()

    def callback():
        observed["callback_ran"] = True
        completed.set()

    def produce(post):
        try:
            handle = post(callback)
            observed["callback_ran_before_post_return"] = observed.get("callback_ran", False)
            with worker._request_callbacks_lock:
                observed["executed_handle_retained"] = handle in worker._request_callbacks
        finally:
            producer_done.set()

    producer = threading.Thread(
        target=contextvars.copy_context().run,
        args=(produce, loop.call_soon_threadsafe),
        daemon=True,
    )
    producer.start()
    await asyncio.wait_for(completed.wait(), 5)
    while not producer_done.is_set():
        await asyncio.sleep(0)
    producer.join()
    return {"output": prompt}

@atexit.register
def finish():
    asyncio.events._ThreadSafeHandle = native_handle
    observed["provider_timer_cancelled"] = provider_timer.cancelled()
    observed["provider_loop_open"] = not loop.is_closed()
    observed["threadsafe_scheduler_restored"] = "call_soon_threadsafe" not in vars(loop)
    Path(__file__).with_name("exit.json").write_text(json.dumps(observed))
    loop.close()
""",
                ["threadsafe callback"],
            )
            observed = json.loads((directory / "exit.json").read_text())

        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "threadsafe callback"}}],
        )
        self.assertEqual(
            observed,
            {
                "callback_ran": True,
                "callback_ran_before_post_return": True,
                "executed_handle_retained": False,
                "provider_timer_cancelled": False,
                "provider_loop_open": True,
                "threadsafe_scheduler_restored": True,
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
producer = None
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
                # Suspend the real dictionary iterator while the producer thread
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
    global producer
    # Keep multiple real handles alive so the underlying iterator has another
    # entry after the controlled writer is released.
    retained.extend(loop.call_later(3600, lambda: None) for _ in range(3))
    retained.append(loop.call_later(3600, lambda value: None, ReentrantArgument()))
    retained.append(asyncio.create_task(background()))
    generator = values()
    retained.append(generator)
    assert await generator.__anext__() == "ready"
    # This independent writer exercises the registry lock while shutdown takes
    # its snapshot; a request executor job must finish before that cleanup phase.
    producer = threading.Thread(
        target=contextvars.copy_context().run,
        args=(produce, loop.call_soon_threadsafe),
    )
    producer.start()
    while not producer_started.is_set():
        await asyncio.sleep(0)
    worker._request_callbacks.armed = True
    return {"output": prompt}

@atexit.register
def finish():
    global clock_offset
    # A failed worker must not leave this fixture's producer thread blocked.
    snapshot_started.set()
    if producer is not None:
        producer.join(5)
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

    def test_tracks_children_in_eager_python_task_contexts(self) -> None:
        if not hasattr(asyncio, "eager_task_factory"):
            self.skipTest("Eager task execution requires Python 3.12")
        for eager in (False, True):
            for scheduling in ("direct", "callback"):
                with (
                    self.subTest(eager=eager, scheduling=scheduling),
                    tempfile.TemporaryDirectory() as temp,
                ):
                    directory = Path(temp)
                    marker = directory / "eager-python-task-context.json"
                    source = """
import asyncio
import atexit
import contextvars
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
selected_context = contextvars.Context()
provider_context = contextvars.Context()
ready = loop.create_future()
provider_ready = loop.create_future()
request_coroutine = None
request_parent = None
request_children = []
provider_children = []
cancelled = []
observed_factory = {}

async def provider_work():
    await asyncio.Future()

provider_task = asyncio.Task(provider_work(), loop=loop, context=selected_context)
loop.run_until_complete(asyncio.sleep(0))

def factory(task_loop, coroutine, **kwargs):
    selected = coroutine is request_coroutine
    if selected:
        observed_factory["no_caller_context"] = kwargs.get("context") is None
        kwargs["context"] = selected_context
        kwargs["eager_start"] = __EAGER__
    task_type = asyncio.tasks._PyTask if selected else asyncio.Task
    task = task_type(coroutine, loop=task_loop, **kwargs)
    if selected:
        observed_factory["context_identity"] = task.get_context() is selected_context
        observed_factory["coroutine_identity"] = task.get_coro() is request_coroutine
    return task

loop.set_task_factory(factory)

def provider_callback(future):
    provider_children.append(loop.create_task(provider_work()))

provider_ready.add_done_callback(provider_callback, context=selected_context)

async def request_child():
    ready.set_result(None)
    try:
        await asyncio.Future()
    finally:
        await asyncio.sleep(0)
        cancelled.append("child")

def start_child():
    request_children.append(loop.create_task(request_child()))

async def background():
    try:
        provider_ready.set_result(None)
        provider_context.run(loop.call_soon, provider_callback, provider_ready)
        if __SCHEDULING__ == "direct":
            start_child()
        else:
            loop.call_soon(start_child)
        await asyncio.Future()
    finally:
        await asyncio.sleep(0)
        cancelled.append("parent")

async def call_api(prompt, options, context):
    global request_coroutine, request_parent
    request_coroutine = background()
    request_parent = loop.create_task(request_coroutine)
    await ready
    await asyncio.sleep(0)
    return {"output": prompt}

def cleanup():
    observed = {
        "parent_done": request_parent.done(),
        "children_done": len(request_children) == 1 and request_children[0].done(),
        "request_cancelled": sorted(cancelled),
        "provider_pending": not provider_task.done(),
        "provider_children_pending": len(provider_children) == 2 and all(not child.done() for child in provider_children),
        "factory_preserved": loop.get_task_factory() is factory,
        "context_keys": sorted(variable.name for variable in selected_context),
        "provider_context_keys": sorted(variable.name for variable in provider_context),
        "factory": observed_factory,
    }
    remaining = [provider_task, *provider_children, *request_children]
    for task in remaining:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*remaining, return_exceptions=True))
    loop.close()
    Path(__MARKER__).write_text(json.dumps(observed), encoding="utf-8")

atexit.register(cleanup)
"""
                    source = (
                        source.replace("__MARKER__", repr(str(marker)))
                        .replace("__EAGER__", repr(eager))
                        .replace("__SCHEDULING__", repr(scheduling))
                    )
                    results = self.run_worker(directory, source, ["context"])
                    observed = json.loads(marker.read_text(encoding="utf-8"))
                    self.assertEqual(
                        results,
                        [{"type": "result", "data": {"output": "context"}}],
                    )
                    self.assertEqual(
                        observed,
                        {
                            "parent_done": True,
                            "children_done": True,
                            "request_cancelled": ["child", "parent"],
                            "provider_pending": True,
                            "provider_children_pending": True,
                            "factory_preserved": True,
                            "context_keys": [],
                            "provider_context_keys": [],
                            "factory": {
                                "no_caller_context": True,
                                "context_identity": True,
                                "coroutine_identity": True,
                            },
                        },
                    )

    def test_tracks_children_in_factory_selected_eager_contexts(self) -> None:
        if not hasattr(asyncio, "eager_task_factory"):
            self.skipTest("Eager task execution requires Python 3.12")
        for eager in (False, True):
            for scheduling in ("direct", "callback", "io"):
                if scheduling == "io" and os.name != "posix":
                    continue
                with (
                    self.subTest(eager=eager, scheduling=scheduling),
                    tempfile.TemporaryDirectory() as temp,
                ):
                    directory = Path(temp)
                    marker = directory / "factory-selected-context.json"
                    source = """
import asyncio
import atexit
import contextvars
import json
import socket
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
selected_context = contextvars.Context()
provider_context = contextvars.Context()
left, right = socket.socketpair()
left.setblocking(False)
right.setblocking(False)
ready = loop.create_future()
provider_ready = loop.create_future()
request_coroutine = None
request_parent = None
request_children = []
provider_children = []
cancelled = []
observed_factory = {}

async def provider_work():
    await asyncio.Future()

provider_task = asyncio.Task(provider_work(), loop=loop, context=selected_context)
loop.run_until_complete(asyncio.sleep(0))

def factory(task_loop, coroutine, **kwargs):
    selected = coroutine is request_coroutine
    if selected:
        observed_factory["no_caller_context"] = kwargs.get("context") is None
        kwargs["context"] = selected_context
        kwargs["eager_start"] = __EAGER__
    task = asyncio.Task(coroutine, loop=task_loop, **kwargs)
    if selected:
        observed_factory["context_identity"] = task.get_context() is selected_context
        observed_factory["coroutine_identity"] = task.get_coro() is request_coroutine
    return task

loop.set_task_factory(factory)

def provider_callback(future):
    provider_children.append(loop.create_task(provider_work()))

provider_ready.add_done_callback(provider_callback, context=selected_context)

async def request_child():
    ready.set_result(None)
    try:
        await asyncio.Future()
    finally:
        cancelled.append("child")

def start_child():
    if __SCHEDULING__ == "io":
        loop.remove_reader(left)
        left.recv(1)
    request_children.append(loop.create_task(request_child()))

async def background():
    try:
        provider_ready.set_result(None)
        provider_context.run(loop.call_soon, provider_callback, provider_ready)
        if __SCHEDULING__ == "direct":
            start_child()
        elif __SCHEDULING__ == "io":
            loop.add_reader(left, start_child)
            right.send(b"x")
        else:
            loop.call_soon(start_child)
        await asyncio.Future()
    finally:
        cancelled.append("parent")

async def call_api(prompt, options, context):
    global request_coroutine, request_parent
    request_coroutine = background()
    request_parent = loop.create_task(request_coroutine)
    await ready
    await asyncio.sleep(0)
    return {"output": prompt}

def cleanup():
    observed = {
        "parent_done": request_parent.done(),
        "children_done": len(request_children) == 1 and request_children[0].done(),
        "request_cancelled": sorted(cancelled),
        "provider_pending": not provider_task.done(),
        "provider_children_pending": len(provider_children) == 2 and all(not child.done() for child in provider_children),
        "factory_preserved": loop.get_task_factory() is factory,
        "context_keys": sorted(variable.name for variable in selected_context),
        "provider_context_keys": sorted(variable.name for variable in provider_context),
        "factory": observed_factory,
    }
    remaining = [provider_task, *provider_children, *request_children]
    for task in remaining:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*remaining, return_exceptions=True))
    left.close()
    right.close()
    loop.close()
    Path(__MARKER__).write_text(json.dumps(observed), encoding="utf-8")

atexit.register(cleanup)
"""
                    source = (
                        source.replace("__MARKER__", repr(str(marker)))
                        .replace("__EAGER__", repr(eager))
                        .replace("__SCHEDULING__", repr(scheduling))
                    )
                    results = self.run_worker(directory, source, ["context"])
                    observed = json.loads(marker.read_text(encoding="utf-8"))
                    self.assertEqual(
                        results,
                        [{"type": "result", "data": {"output": "context"}}],
                    )
                    self.assertEqual(
                        observed,
                        {
                            "parent_done": True,
                            "children_done": True,
                            "request_cancelled": ["child", "parent"],
                            "provider_pending": True,
                            "provider_children_pending": True,
                            "factory_preserved": True,
                            "context_keys": [],
                            "provider_context_keys": [],
                            "factory": {
                                "no_caller_context": True,
                                "context_identity": True,
                                "coroutine_identity": True,
                            },
                        },
                    )

    def test_tracks_python_task_callbacks_in_factory_selected_contexts(self) -> None:
        if sys.version_info < (3, 11):
            self.skipTest("Explicit Task contexts require Python 3.11")
        for scheduling in ("step", "wakeup"):
            with (
                self.subTest(scheduling=scheduling),
                tempfile.TemporaryDirectory() as temp,
            ):
                directory = Path(temp)
                marker = directory / "python-task-context.json"
                source = """
import asyncio
import atexit
import contextvars
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
selected_context = contextvars.Context()
provider_context = contextvars.Context()
ready = loop.create_future()
wakeup = loop.create_future()
provider_ready = loop.create_future()
request_coroutine = None
request_parent = None
children = {}
cancelled = []
observed_factory = {}

async def background_child(label):
    try:
        if label == "request callback":
            ready.set_result(None)
        await loop.create_future()
    finally:
        await asyncio.sleep(0)
        cancelled.append(label)

class PythonTask(asyncio.tasks._PyTask):
    def spawn_child(self, label):
        children[label] = loop.create_task(background_child(label))

provider_task = PythonTask(
    background_child("provider parent"), loop=loop, context=selected_context
)
loop.run_until_complete(asyncio.sleep(0))

def factory(task_loop, coroutine, **kwargs):
    selected = coroutine is request_coroutine
    if selected:
        observed_factory["no_caller_context"] = kwargs.get("context") is None
        kwargs["context"] = selected_context
    task_type = PythonTask if selected else asyncio.Task
    task = task_type(coroutine, loop=task_loop, **kwargs)
    if selected:
        observed_factory["context_identity"] = task._context is selected_context
        observed_factory["coroutine_identity"] = task.get_coro() is request_coroutine
    return task

loop.set_task_factory(factory)
provider_ready.add_done_callback(
    lambda future: provider_task.spawn_child("provider future"),
    context=selected_context,
)

async def background():
    try:
        if __SCHEDULING__ == "wakeup":
            await wakeup
        provider_ready.set_result(None)
        provider_context.run(loop.call_soon, provider_task.spawn_child, "provider context")
        loop.call_soon(provider_task.spawn_child, "request callback")
        await loop.create_future()
    finally:
        await asyncio.sleep(0)
        cancelled.append("request parent")

async def call_api(prompt, options, context):
    global request_coroutine, request_parent
    request_coroutine = background()
    request_parent = loop.create_task(request_coroutine)
    await asyncio.sleep(0)
    wakeup.set_result(None)
    await ready
    return {"output": prompt}

def cleanup():
    observed = {
        "parent_done": request_parent.done(),
        "request_child_done": children["request callback"].done(),
        "cancelled": sorted(cancelled),
        "provider_pending": not provider_task.done(),
        "provider_children_pending": all(
            not children[label].done() for label in ("provider future", "provider context")
        ),
        "factory_preserved": loop.get_task_factory() is factory,
        "context_keys": sorted(variable.name for variable in selected_context),
        "provider_context_keys": sorted(variable.name for variable in provider_context),
        "factory": observed_factory,
    }
    remaining = [provider_task, request_parent, *children.values()]
    for task in remaining:
        task.cancel()
    loop.run_until_complete(asyncio.gather(*remaining, return_exceptions=True))
    loop.close()
    Path(__MARKER__).write_text(json.dumps(observed), encoding="utf-8")

atexit.register(cleanup)
"""
                source = source.replace("__MARKER__", repr(str(marker))).replace(
                    "__SCHEDULING__", repr(scheduling)
                )
                results = self.run_worker(directory, source, ["context"])
                observed = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results,
                    [{"type": "result", "data": {"output": "context"}}],
                )
                self.assertEqual(
                    observed,
                    {
                        "parent_done": True,
                        "request_child_done": True,
                        "cancelled": ["request callback", "request parent"],
                        "provider_pending": True,
                        "provider_children_pending": True,
                        "factory_preserved": True,
                        "context_keys": [],
                        "provider_context_keys": [],
                        "factory": {
                            "no_caller_context": True,
                            "context_identity": True,
                            "coroutine_identity": True,
                        },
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

    def test_drains_executor_jobs_after_request_future_cancellation(self) -> None:
        for executor_mode in ("lazy default", "provider default", "custom"):
            with self.subTest(executor_mode=executor_mode):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "cancelled-executor.json"
                    source = """
import asyncio
import atexit
import concurrent.futures
import contextvars
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
mode = __MODE__
payload = object()
request_started = threading.Event()
request_release = threading.Event()
callback_done = threading.Event()
provider_context = contextvars.Context()
awaiting_request = asyncio.Event()
request_task = None
request_future = None
public_future = None
unrelated_future = None
unrelated_source = concurrent.futures.Future()
submission_checks = []
request_sources = []
shutdown_calls = []

def request_job(argument):
    assert argument is payload
    request_started.set()
    request_release.wait()
    loop.call_soon_threadsafe(callback_done.set)
    callback_done.wait()
    return "request executor finished"

def provider_job():
    return "provider executor preserved"

class ProviderExecutor(concurrent.futures.ThreadPoolExecutor):
    def submit(self, fn, /, *args, **kwargs):
        result = super().submit(fn, *args, **kwargs)
        if fn is request_job:
            submission_checks.append(args == (payload,) and not kwargs)
            request_sources.append(result)
        return result

    def shutdown(self, *args, **kwargs):
        shutdown_calls.append("provider executor shutdown")
        return super().shutdown(*args, **kwargs)

executor = None if mode == "lazy default" else ProviderExecutor(max_workers=2)
if mode == "provider default":
    loop.set_default_executor(executor)
selected = executor if mode == "custom" else None
provider_future = None
native_run = loop.run_in_executor
native_bridge = asyncio.futures.wrap_future

def provider_run(executor_arg, func, *args):
    global public_future, unrelated_future
    if func is request_job:
        submission_checks.append(executor_arg is selected and args == (payload,))
        # A custom submission can create an unrelated bridge before returning.
        # Only the actual returned Future belongs to this request invocation.
        unrelated_future = asyncio.futures.wrap_future(unrelated_source, loop=loop)
    result = native_run(executor_arg, func, *args)
    if func is request_job:
        public_future = result
    return result

loop.run_in_executor = provider_run

def provider_after_request(future):
    global provider_future
    provider_future = loop.run_in_executor(selected, provider_job)

def release_job(remaining):
    if remaining:
        loop.call_soon(release_job, remaining - 1, context=provider_context)
    else:
        request_release.set()

async def background():
    global request_future
    request_future = loop.run_in_executor(selected, request_job, payload)
    request_future.add_done_callback(provider_after_request, context=provider_context)
    while not request_started.is_set():
        await asyncio.sleep(0)
    try:
        awaiting_request.set()
        await request_future
    finally:
        # Keep the job alive beyond task cancellation, without timing sleeps.
        # Its provider callbacks must run while cleanup waits for the real job.
        loop.call_soon(release_job, 10, context=provider_context)

async def call_api(prompt, options, context):
    global request_task
    request_task = asyncio.create_task(background())
    await awaiting_request.wait()
    return {"output": "executor running"}

@atexit.register
def finish():
    state = {
        "request_done": request_task.done(),
        "public_future_preserved": request_future is public_future,
        "public_future_cancelled": request_future.cancelled(),
        "callback_completed": callback_done.is_set(),
        "submission_preserved": all(submission_checks),
        "sources_completed": all(future.done() for future in request_sources),
        "provider_submitted": provider_future is not None,
        "unrelated_pending": not unrelated_future.done(),
        "shutdown_calls": list(shutdown_calls),
        "run_method_preserved": loop.run_in_executor is provider_run,
        "bridge_restored": asyncio.futures.wrap_future is native_bridge,
        "loop_open": not loop.is_closed(),
    }
    try:
        unrelated_source.set_result("unrelated bridge preserved")
        if provider_future is not None:
            state["provider_result"] = loop.run_until_complete(provider_future)
        loop.run_until_complete(unrelated_future)
        if executor is not None:
            executor.shutdown()
        else:
            loop.run_until_complete(loop.shutdown_default_executor())
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MODE__", repr(executor_mode)).replace("__MARKER__", repr(str(marker)))
                    results = self.run_worker(directory, source, ["first"])
                    state = json.loads(marker.read_text(encoding="utf-8"))

                expected = {
                    "request_done": True,
                    "public_future_preserved": True,
                    "public_future_cancelled": True,
                    "callback_completed": True,
                    "submission_preserved": True,
                    "sources_completed": True,
                    "provider_submitted": True,
                    "unrelated_pending": True,
                    "shutdown_calls": [],
                    "run_method_preserved": True,
                    "bridge_restored": True,
                    "loop_open": True,
                }
                expected["provider_result"] = "provider executor preserved"
                self.assertEqual(
                    results,
                    [{"type": "result", "data": {"output": "executor running"}}],
                )
                self.assertEqual(state, expected)

    def test_drains_executor_with_pending_cancellation_callbacks(self) -> None:
        for cancel_mode in ("before cleanup", "before return"):
            with self.subTest(cancel_mode=cancel_mode):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "executor-cancellation-order.json"
                    source = """
import asyncio
import atexit
import contextvars
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.Context()
started = threading.Event()
release = threading.Event()
callback_done = threading.Event()
mode = __MODE__
future = None
native_run = loop.run_in_executor
native_bridge = asyncio.futures.wrap_future

def work():
    started.set()
    release.wait()
    loop.call_soon_threadsafe(callback_done.set)
    callback_done.wait()

def provider_run(executor, func, *args):
    result = native_run(executor, func, *args)
    if mode == "before return":
        assert started.wait(2)
        result.cancel()
    return result

loop.run_in_executor = provider_run

def release_job(remaining):
    if remaining:
        loop.call_soon(release_job, remaining - 1, context=provider_context)
    else:
        release.set()

def cancel_job():
    future.cancel()
    loop.call_soon(release_job, 10, context=provider_context)

def schedule_cancel():
    loop.call_soon(cancel_job, context=provider_context)

async def call_api(prompt, options, context):
    global future
    future = loop.run_in_executor(None, work)
    while not started.is_set():
        await asyncio.sleep(0)
    # The outer callback runs before run_until_complete stops. The inner one
    # stays queued before the next cleanup Task, and queues done callbacks after it.
    loop.call_soon(schedule_cancel, context=provider_context)
    return {"output": "executor submitted"}

@atexit.register
def finish():
    state = {
        "future_cancelled": future.cancelled(),
        "callback_completed": callback_done.is_set(),
        "bridge_restored": asyncio.futures.wrap_future is native_bridge,
        "method_preserved": loop.run_in_executor is provider_run,
        "loop_open": not loop.is_closed(),
    }
    try:
        loop.run_until_complete(loop.shutdown_default_executor())
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MODE__", repr(cancel_mode)).replace("__MARKER__", repr(str(marker)))
                    results = self.run_worker(directory, source, ["first"])
                    state = json.loads(marker.read_text(encoding="utf-8"))

                self.assertEqual(
                    results,
                    [{"type": "result", "data": {"output": "executor submitted"}}],
                )
                self.assertEqual(
                    state,
                    {
                        "future_cancelled": True,
                        "callback_completed": True,
                        "bridge_restored": True,
                        "method_preserved": True,
                        "loop_open": True,
                    },
                )

    def test_preserves_executor_queued_cancellation_and_exception_delivery(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "executor-contract.json"
            source = """
import asyncio
import atexit
import concurrent.futures
import contextvars
import gc
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.Context()
provider_started = threading.Event()
provider_release = threading.Event()
queued_ran = threading.Event()
cleanup_release = threading.Event()
failure = RuntimeError("awaited executor failure")
cleanup_failure = RuntimeError("unawaited cleanup failure")
sources = {}
returned = {}
shutdown_calls = []
errors = []
state = {}

def handle_error(loop, context):
    errors.append({
        "message": context["message"],
        "cleanup_exception": context.get("exception") is cleanup_failure,
    })

loop.set_exception_handler(handle_error)

class ProviderExecutor(concurrent.futures.ThreadPoolExecutor):
    def submit(self, fn, /, *args, **kwargs):
        future = super().submit(fn, *args, **kwargs)
        sources[fn] = future
        return future

    def shutdown(self, *args, **kwargs):
        shutdown_calls.append("shutdown")
        return super().shutdown(*args, **kwargs)

executor = ProviderExecutor(max_workers=1)

def provider_job():
    provider_started.set()
    provider_release.wait()
    return "provider completed"

provider_future = executor.submit(provider_job)
assert provider_started.wait(2)

def queued_job():
    queued_ran.set()

def failing_job():
    raise failure

def cleanup_job():
    cleanup_release.wait()
    raise cleanup_failure

native_run = loop.run_in_executor
native_bridge = asyncio.futures.wrap_future

def provider_run(executor_arg, func, *args):
    assert executor_arg is executor
    result = native_run(executor_arg, func, *args)
    returned[func] = result
    return result

loop.run_in_executor = provider_run

def release_cleanup(remaining):
    if remaining:
        loop.call_soon(release_cleanup, remaining - 1, context=provider_context)
    else:
        cleanup_release.set()

async def call_api(prompt, options, context):
    queued = loop.run_in_executor(executor, queued_job)
    state["queued_identity"] = queued is returned[queued_job]
    queued.cancel()
    for _ in range(4):
        await asyncio.sleep(0)
    state["queued_cancelled"] = queued.cancelled() and sources[queued_job].cancelled()
    provider_release.set()
    state["provider_result"] = await asyncio.wrap_future(provider_future, loop=loop)
    awaited = loop.run_in_executor(executor, failing_job)
    state["exception_identity"] = awaited is returned[failing_job]
    try:
        await awaited
    except RuntimeError as error:
        state["exception_preserved"] = error is failure
    for _ in range(4):
        await asyncio.sleep(0)
    gc.collect()
    state["awaited_errors"] = list(errors)
    state["executor_usable"] = executor.submit(str, "still usable").result()
    # This exception remains pending until shutdown, which must report it once
    # and retrieve the original public Future just as ordinary cleanup does.
    loop.run_in_executor(executor, cleanup_job)
    loop.call_soon(release_cleanup, 10, context=provider_context)
    return {"output": "executor contract preserved"}

@atexit.register
def finish():
    gc.collect()
    state.update({
        "queued_ran": queued_ran.is_set(),
        "errors": errors,
        "shutdown_calls": list(shutdown_calls),
        "method_preserved": loop.run_in_executor is provider_run,
        "bridge_restored": asyncio.futures.wrap_future is native_bridge,
        "loop_open": not loop.is_closed(),
    })
    try:
        executor.shutdown()
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "executor contract preserved"}}],
        )
        self.assertEqual(
            state,
            {
                "queued_identity": True,
                "queued_cancelled": True,
                "provider_result": "provider completed",
                "exception_identity": True,
                "exception_preserved": True,
                "awaited_errors": [],
                "queued_ran": False,
                "errors": [
                    {
                        "message": "Error in a request executor job",
                        "cleanup_exception": True,
                    }
                ],
                "shutdown_calls": [],
                "method_preserved": True,
                "bridge_restored": True,
                "loop_open": True,
                "executor_usable": "still usable",
            },
        )

    def test_respects_provider_retrieval_of_executor_exceptions(self) -> None:
        for retrieval, timing in (
            ("exception", "early"),
            ("result", "early"),
            ("exception", "late"),
            (None, "late"),
            ("exception", "before_return"),
        ):
            with (
                self.subTest(retrieval=retrieval, timing=timing),
                tempfile.TemporaryDirectory() as temp,
            ):
                directory = Path(temp)
                marker = directory / "executor-exception-observation.json"
                source = """
import asyncio
import atexit
import concurrent.futures
import contextvars
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.Context()
executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
started = threading.Event()
release = threading.Event()
observed = asyncio.Event()
failure = RuntimeError("provider executor failure")
public_future = None
returned = None
call_returned = False
cleanup_started = False
retrieved = []
errors = []
retrieval = __RETRIEVAL__
timing = __TIMING__

def handle_error(loop, context):
    errors.append({
        "message": context["message"],
        "exception_identity": context.get("exception") is failure,
        "future_identity": context.get("future") is public_future,
    })

loop.set_exception_handler(handle_error)

def failing_job():
    started.set()
    release.wait()
    raise failure

native_run = loop.run_in_executor

def provider_run(executor_arg, func, *args):
    global returned
    assert executor_arg is executor and func is failing_job and not args
    returned = native_run(executor_arg, func, *args)
    return returned

loop.run_in_executor = provider_run

def consume(future):
    if retrieval == "result":
        try:
            future.result()
        except RuntimeError as error:
            result = error
    else:
        result = future.exception()
    retrieved.append({
        "future_identity": future is public_future,
        "exception_identity": result is failure,
        "after_return": call_returned,
    })
    observed.set()

def release_after_cleanup(turn):
    # Let Task cancellation and its gather complete before releasing the real
    # executor job. This finite callback chain does not depend on elapsed time.
    if turn == 4 and timing == "late" and retrieval is not None:
        public_future.add_done_callback(consume)
    if turn < 8:
        loop.call_soon(release_after_cleanup, turn + 1, context=provider_context)
    else:
        release.set()

async def request_background():
    global cleanup_started
    try:
        await asyncio.Future()
    finally:
        cleanup_started = True
        loop.call_soon(release_after_cleanup, 0, context=provider_context)

async def call_api(prompt, options, context):
    global public_future, call_returned
    public_future = loop.run_in_executor(executor, failing_job)
    assert public_future is returned
    assert started.wait(2)
    if timing != "late":
        public_future.add_done_callback(consume)
    if timing == "before_return":
        release.set()
        await observed.wait()
    else:
        loop.create_task(request_background())
        await asyncio.sleep(0)
    call_returned = True
    return {"output": "executor submitted"}

@atexit.register
def finish():
    state = {
        "done": public_future.done(),
        "cancelled": public_future.cancelled(),
        "public_identity": public_future is returned,
        "retrieved": retrieved,
        "diagnostics": list(errors),
        "cleanup_started": cleanup_started,
        "provider_method_preserved": loop.run_in_executor is provider_run,
        "loop_open": not loop.is_closed(),
    }
    try:
        public_future.exception()
        executor.shutdown()
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
"""
                source = (
                    source.replace("__RETRIEVAL__", repr(retrieval))
                    .replace("__TIMING__", repr(timing))
                    .replace("__MARKER__", repr(str(marker)))
                )
                results = self.run_worker(directory, source, ["first"])
                state = json.loads(marker.read_text(encoding="utf-8"))
                self.assertEqual(
                    results,
                    [{"type": "result", "data": {"output": "executor submitted"}}],
                )
                self.assertEqual(
                    state,
                    {
                        "done": True,
                        "cancelled": False,
                        "public_identity": True,
                        "retrieved": (
                            [
                                {
                                    "future_identity": True,
                                    "exception_identity": True,
                                    "after_return": timing != "before_return",
                                }
                            ]
                            if retrieval is not None
                            else []
                        ),
                        "diagnostics": (
                            [
                                {
                                    "message": "Error in a request executor job",
                                    "exception_identity": True,
                                    "future_identity": True,
                                }
                            ]
                            if retrieval is None
                            else []
                        ),
                        "cleanup_started": timing != "before_return",
                        "provider_method_preserved": True,
                        "loop_open": True,
                    },
                )

    def test_consumes_private_executor_errors_before_cleanup_callbacks(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "executor-private-error.json"
            source = """
import asyncio
import atexit
import concurrent.futures
import contextvars
import gc
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_context = contextvars.Context()
started = threading.Event()
release = threading.Event()
bridges_queued = threading.Event()
failure = RuntimeError("executor completed before cleanup")
source_future = None
future = None
errors = []
loop.set_exception_handler(lambda loop, context: errors.append(context["message"]))

class ProviderExecutor(concurrent.futures.ThreadPoolExecutor):
    def submit(self, fn, /, *args, **kwargs):
        global source_future
        source_future = super().submit(fn, *args, **kwargs)
        return source_future

executor = ProviderExecutor(max_workers=1)

def work():
    started.set()
    release.wait()
    raise failure

def release_before_loop_stops():
    release.set()
    assert bridges_queued.wait(2)

async def call_api(prompt, options, context):
    global future
    future = loop.run_in_executor(executor, work)
    assert started.wait(2)
    # Registered after submission, this runs after all installed bridges have
    # queued their state setters, while the loop is still in the outer callback.
    source_future.add_done_callback(lambda completed: bridges_queued.set())
    loop.call_soon(release_before_loop_stops, context=provider_context)
    return {"output": "executor error queued"}

@atexit.register
def finish():
    global source_future
    state = {"public_exception_preserved": future.exception() is failure}
    source_future = None
    gc.collect()
    state["errors"] = list(errors)
    state["loop_open"] = not loop.is_closed()
    executor.shutdown()
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "executor error queued"}}],
        )
        self.assertEqual(
            state,
            {"public_exception_preserved": True, "errors": [], "loop_open": True},
        )

    def test_preserves_process_executor_callable_and_future_contract(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "process-executor.json"
            source = """
import asyncio
import atexit
import concurrent.futures
import gc
import json
import multiprocessing
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
submissions = []
returned = []
errors = []
shutdown_calls = []
state = {}

class ProviderExecutor(concurrent.futures.ProcessPoolExecutor):
    def submit(self, fn, /, *args, **kwargs):
        submissions.append((fn, args, kwargs))
        return super().submit(fn, *args, **kwargs)

    def shutdown(self, *args, **kwargs):
        shutdown_calls.append("shutdown")
        return super().shutdown(*args, **kwargs)

executor = ProviderExecutor(
    max_workers=1, mp_context=multiprocessing.get_context("spawn")
)
native_run = loop.run_in_executor
native_bridge = asyncio.futures.wrap_future
loop.set_exception_handler(lambda loop, context: errors.append(context["message"]))

def provider_run(executor_arg, func, *args):
    assert executor_arg is executor
    future = native_run(executor_arg, func, *args)
    returned.append(future)
    return future

loop.run_in_executor = provider_run

async def call_api(prompt, options, context):
    successful = loop.run_in_executor(executor, pow, 2, 5)
    state["success_identity"] = successful is returned[-1]
    state["result"] = await successful
    failed = loop.run_in_executor(executor, int, "invalid")
    state["failure_identity"] = failed is returned[-1]
    try:
        await failed
    except ValueError:
        state["exception_preserved"] = True
    state["submissions_preserved"] = submissions == [
        (pow, (2, 5), {}), (int, ("invalid",), {})
    ]
    state["executor_usable"] = executor.submit(pow, 3, 2).result()
    for _ in range(4):
        await asyncio.sleep(0)
    gc.collect()
    return {"output": "process executor preserved"}

@atexit.register
def finish():
    gc.collect()
    state.update({
        "errors": errors,
        "shutdown_calls": list(shutdown_calls),
        "method_preserved": loop.run_in_executor is provider_run,
        "bridge_restored": asyncio.futures.wrap_future is native_bridge,
        "loop_open": not loop.is_closed(),
    })
    try:
        executor.shutdown()
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "process executor preserved"}}],
        )
        self.assertEqual(
            state,
            {
                "success_identity": True,
                "result": 32,
                "failure_identity": True,
                "exception_preserved": True,
                "submissions_preserved": True,
                "errors": [],
                "shutdown_calls": [],
                "method_preserved": True,
                "bridge_restored": True,
                "loop_open": True,
                "executor_usable": 9,
            },
        )

    def test_restores_executor_bridge_after_overlapping_submissions(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "executor-bridge.json"
            source = """
import asyncio
import atexit
import concurrent.futures
import contextvars
import json
import threading
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
executor = concurrent.futures.ThreadPoolExecutor(max_workers=2)
native_run = loop.run_in_executor
native_bridge = asyncio.futures.wrap_future
native_public_bridge = asyncio.wrap_future
entered = [threading.Event(), threading.Event()]
release = [threading.Event(), threading.Event()]
observed = [None, None]
returned = {}
futures = {}
errors = []
state = {}
failure = RuntimeError("synchronous submit failure")

def provider_bridge(*args, **kwargs):
    return native_bridge(*args, **kwargs)

def work(argument):
    return argument

def provider_run(executor_arg, func, *args):
    assert executor_arg is executor and func is work
    argument = args[0]
    if argument in (0, 1):
        observed[argument] = asyncio.futures.wrap_future
        entered[argument].set()
        assert release[argument].wait(2)
    elif argument == "outer":
        futures["inner"] = loop.run_in_executor(executor, work, "inner")
    elif argument == "replace":
        asyncio.futures.wrap_future = provider_bridge
    elif argument == "raise":
        raise failure
    result = native_run(executor_arg, func, *args)
    returned[argument] = result
    return result

loop.run_in_executor = provider_run

def submit(index):
    try:
        futures[index] = loop.run_in_executor(executor, work, index)
    except BaseException as error:
        errors.append(str(error))

async def call_api(prompt, options, context):
    threads = []
    try:
        for index in (0, 1):
            thread = threading.Thread(
                target=contextvars.copy_context().run, args=(submit, index)
            )
            threads.append(thread)
            thread.start()
            assert entered[index].wait(2)
        release[0].set()
        threads[0].join(2)
        assert not threads[0].is_alive()
        state["overlap_preserved"] = (
            asyncio.futures.wrap_future is observed[1]
            and observed[0] is observed[1]
        )
    finally:
        for event in release:
            event.set()
        for thread in threads:
            thread.join(2)
    state["concurrent_restored"] = asyncio.futures.wrap_future is native_bridge
    state["concurrent_results"] = await asyncio.gather(futures[0], futures[1])
    futures["outer"] = loop.run_in_executor(executor, work, "outer")
    state["nested_results"] = await asyncio.gather(futures["inner"], futures["outer"])
    state["nested_restored"] = asyncio.futures.wrap_future is native_bridge
    futures["replace"] = loop.run_in_executor(executor, work, "replace")
    state["replacement_preserved"] = asyncio.futures.wrap_future is provider_bridge
    state["replacement_result"] = await futures["replace"]
    asyncio.futures.wrap_future = native_bridge
    try:
        loop.run_in_executor(executor, work, "raise")
    except RuntimeError as error:
        state["exception_preserved"] = error is failure
    state["exception_restored"] = asyncio.futures.wrap_future is native_bridge
    state["public_futures_preserved"] = all(
        future is returned[key] for key, future in futures.items()
    )
    state["public_bridge_preserved"] = asyncio.wrap_future is native_public_bridge
    state["thread_errors"] = errors
    return {"output": "executor bridges preserved"}

@atexit.register
def finish():
    state["method_preserved"] = loop.run_in_executor is provider_run
    state["bridge_restored"] = asyncio.futures.wrap_future is native_bridge
    executor.shutdown()
    loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(
            results,
            [{"type": "result", "data": {"output": "executor bridges preserved"}}],
        )
        self.assertEqual(
            state,
            {
                "overlap_preserved": True,
                "concurrent_restored": True,
                "concurrent_results": [0, 1],
                "nested_results": ["inner", "outer"],
                "nested_restored": True,
                "replacement_preserved": True,
                "replacement_result": "replace",
                "exception_preserved": True,
                "exception_restored": True,
                "public_futures_preserved": True,
                "public_bridge_preserved": True,
                "thread_errors": [],
                "method_preserved": True,
                "bridge_restored": True,
            },
        )

    def test_preserves_create_task_coroutine_keyword(self) -> None:
        modes = ["positional", "keyword"]
        if sys.version_info >= (3, 11):
            modes.append("factory_context")
        for mode in modes:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as temp:
                source = """
import asyncio
import contextvars

setting = contextvars.ContextVar("setting", default="implicit")
explicit_context = contextvars.Context()
explicit_context.run(setting.set, "explicit")
submitted = None
previous_loop = None
factory_observations = []

async def child(value):
    await asyncio.sleep(0)
    return [value, setting.get()]

def factory(task_loop, coro, **kwargs):
    if getattr(coro, "__name__", "") == "child":
        factory_observations.append({
            "coroutine_preserved": coro is submitted,
            "context_preserved": kwargs.get("context") is explicit_context,
        })
    return asyncio.Task(coro, loop=task_loop, **kwargs)

async def call_api(prompt, options, context):
    global submitted, previous_loop
    loop = asyncio.get_running_loop()
    same_loop = previous_loop is None or loop is previous_loop
    previous_loop = loop
    factory_observations.clear()
    kwargs = {"name": prompt + " task"}
    if __MODE__ == "factory_context":
        loop.set_task_factory(factory)
        kwargs["context"] = explicit_context
    submitted = child(prompt)
    if __MODE__ == "positional":
        task = loop.create_task(submitted, **kwargs)
    else:
        task = loop.create_task(coro=submitted, **kwargs)
    value = await task
    return {
        "output": value,
        "name": task.get_name(),
        "coroutine_preserved": task.get_coro() is submitted,
        "same_loop": same_loop,
        "factory_observations": list(factory_observations),
    }
""".replace("__MODE__", repr(mode))
                results = self.run_worker(Path(temp), source, ["first", "second"])
                self.assertEqual(
                    results,
                    [
                        {
                            "type": "result",
                            "data": {
                                "output": [
                                    prompt,
                                    "explicit"
                                    if mode == "factory_context"
                                    else "implicit",
                                ],
                                "name": prompt + " task",
                                "coroutine_preserved": True,
                                "same_loop": True,
                                "factory_observations": (
                                    [
                                        {
                                            "coroutine_preserved": True,
                                            "context_preserved": True,
                                        }
                                    ]
                                    if mode == "factory_context"
                                    else []
                                ),
                            },
                        }
                        for prompt in ("first", "second")
                    ],
                )

    def test_avoids_loop_wide_scans_for_default_request_tasks(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "default-task-fanout.json"
            source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_release = asyncio.Event()
request_started = asyncio.Event()
request_task = None
finalized = []

async def provider_work():
    await provider_release.wait()
    return "provider finished"

async def request_work():
    try:
        request_started.set()
        await asyncio.Future()
    finally:
        finalized.append("request finished")

provider_task = loop.create_task(provider_work())
loop.run_until_complete(asyncio.sleep(0))

async def call_api(prompt, options, context):
    global request_task
    previous_all_tasks = asyncio.all_tasks
    scans = 0
    def observed_all_tasks(task_loop=None):
        nonlocal scans
        scans += 1
        return previous_all_tasks(task_loop)
    asyncio.all_tasks = observed_all_tasks
    try:
        values = await asyncio.gather(
            *(asyncio.sleep(0, result=value) for value in range(64))
        )
        request_task = loop.create_task(request_work())
        await request_started.wait()
    finally:
        asyncio.all_tasks = previous_all_tasks
    return {"output": values, "loop_scans": scans}

@atexit.register
def finish():
    state = {
        "request_done": request_task.done(),
        "provider_pending": not provider_task.done(),
        "finalized": list(finalized),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_release.set()
        state["provider_result"] = loop.run_until_complete(provider_task)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__MARKER__", repr(str(marker)))
            results = self.run_worker(directory, source, ["first"])
            state = json.loads(marker.read_text(encoding="utf-8"))
            self.assertEqual(
                state,
                {
                    "request_done": True,
                    "provider_pending": True,
                    "finalized": ["request finished"],
                    "loop_open": True,
                    "provider_result": "provider finished",
                },
            )
            self.assertEqual(
                results,
                [
                    {
                        "type": "result",
                        "data": {"output": list(range(64)), "loop_scans": 0},
                    }
                ],
            )

    def test_rechecks_custom_factories_after_default_task_creation(self) -> None:
        for shadow_getter in (False, True):
            with self.subTest(shadow_getter=shadow_getter):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "changed-task-factory.json"
                    source = """
import asyncio
import atexit
import contextvars
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_release = asyncio.Event()
request_started = asyncio.Event()
provider_task = None
request_task = None
reused = None
submitted = None
coroutine_preserved = False
native_get_task_factory = loop.get_task_factory
direct_eager = hasattr(asyncio, "eager_task_factory")

async def provider_work():
    await provider_release.wait()
    return "provider finished"

async def request_work():
    request_started.set()
    await asyncio.Future()

async def coalesced_work():
    raise AssertionError("the factory reuses provider work")

def provider_factory(task_loop, coroutine, **kwargs):
    global coroutine_preserved
    assert task_loop is loop
    if getattr(coroutine, "__name__", "") == "coalesced_work":
        coroutine_preserved = coroutine is submitted
        coroutine.close()
        return provider_task
    return asyncio.Task(coroutine, loop=loop, **kwargs)

def provider_factory_view():
    # Native create_task still uses the factory selected by set_task_factory.
    return None

if not direct_eager:
    provider_task = loop.create_task(provider_work())
    loop.run_until_complete(asyncio.sleep(0))

async def call_api(prompt, options, context):
    global provider_task, request_task, reused, submitted
    previous_all_tasks = asyncio.all_tasks
    scans = 0
    def observed_all_tasks(task_loop=None):
        nonlocal scans
        scans += 1
        return previous_all_tasks(task_loop)
    asyncio.all_tasks = observed_all_tasks
    try:
        values = await asyncio.gather(
            *(asyncio.sleep(0, result=value) for value in range(16))
        )
        ordinary_scans = scans
        if direct_eager:
            # Suspend before a native Task step is observed or an entry snapshot
            # can record this provider Context. A custom creator may reuse it.
            provider_task = asyncio.Task(
                provider_work(), loop=loop,
                context=contextvars.Context(), eager_start=True,
            )
        loop.set_task_factory(provider_factory)
        if __SHADOW_GETTER__:
            loop.get_task_factory = provider_factory_view
        submitted = coalesced_work()
        reused = loop.create_task(submitted)
        request_task = loop.create_task(request_work())
        factory_scans = scans - ordinary_scans
        await request_started.wait()
    finally:
        asyncio.all_tasks = previous_all_tasks
    return {
        "output": values,
        "ordinary_scans": ordinary_scans,
        "custom_factory_observed": factory_scans > 0,
    }

@atexit.register
def finish():
    state = {
        "request_done": request_task.done(),
        "provider_pending": not provider_task.done(),
        "returned_task_preserved": reused is provider_task,
        "coroutine_preserved": coroutine_preserved,
        "factory_preserved": native_get_task_factory() is provider_factory,
        "getter_preserved": (
            loop.get_task_factory is provider_factory_view
            if __SHADOW_GETTER__ else "get_task_factory" not in vars(loop)
        ),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_release.set()
        state["provider_result"] = loop.run_until_complete(provider_task)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
"""
                    source = source.replace("__MARKER__", repr(str(marker))).replace(
                        "__SHADOW_GETTER__", repr(shadow_getter)
                    )
                    results = self.run_worker(directory, source, ["first"])
                    state = json.loads(marker.read_text(encoding="utf-8"))
                    self.assertEqual(
                        state,
                        {
                            "request_done": True,
                            "provider_pending": True,
                            "returned_task_preserved": True,
                            "coroutine_preserved": True,
                            "factory_preserved": True,
                            "getter_preserved": True,
                            "loop_open": True,
                            "provider_result": "provider finished",
                        },
                    )
                    self.assertEqual(
                        results,
                        [
                            {
                                "type": "result",
                                "data": {
                                    "output": list(range(16)),
                                    "ordinary_scans": 0,
                                    "custom_factory_observed": hasattr(
                                        asyncio.Task, "get_context"
                                    ),
                                },
                            }
                        ],
                    )

    def test_preserves_provider_tasks_reused_by_creation_hooks(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        cases = [
            (creation_hook, eager, "import")
            for creation_hook in ("factory", "override", "read_only_factory")
            for eager in eager_modes
        ]
        if hasattr(asyncio, "eager_task_factory"):
            cases.extend(
                [
                    ("factory", False, "provider eager"),
                    ("factory", False, "request eager"),
                ]
            )
        for creation_hook, eager, origin in cases:
            provider_owned = origin != "request eager"
            with self.subTest(creation_hook=creation_hook, eager=eager, origin=origin):
                with tempfile.TemporaryDirectory() as temp:
                    directory = Path(temp)
                    marker = directory / "reused-provider-task.json"
                    source = (
                        """
import asyncio
import atexit
import contextvars
import json
import sys
from pathlib import Path

class ReadOnlyLoop(asyncio.SelectorEventLoop):
    @property
    def create_task(self):
        return super().create_task

hook = __HOOK__
eager = __EAGER__
origin = __ORIGIN__
loop = ReadOnlyLoop() if hook == "read_only_factory" else asyncio.new_event_loop()
asyncio.set_event_loop(loop)
provider_wakeup = asyncio.Event()
provider_release = asyncio.Event()
provider_child_started = asyncio.Event()
request_started = asyncio.Event()
request_child_started = asyncio.Event()
provider_child = None
request_child = None
request_task = None
submitted = None
reused = None
finalized = []
inputs = []

async def provider_child_work():
    try:
        provider_child_started.set()
        await provider_release.wait()
        return "provider child completed"
    finally:
        finalized.append("provider child")

async def provider_work():
    global provider_child
    try:
        await provider_wakeup.wait()
        provider_child = asyncio.create_task(provider_child_work())
        await provider_release.wait()
        return "provider completed"
    finally:
        finalized.append("provider")

provider_task = None
if origin == "import":
    provider_task = loop.create_task(provider_work())
    loop.run_until_complete(asyncio.sleep(0))
native_create_task = loop.create_task

def create_normal(coroutine, **kwargs):
    if hook == "override":
        return native_create_task(coroutine, **kwargs)
    if eager:
        return asyncio.eager_task_factory(loop, coroutine, **kwargs)
    return asyncio.Task(coroutine, loop=loop, **kwargs)

def create_for_provider(coroutine, **kwargs):
    name = getattr(coroutine, "__name__", "")
    if name == "coalesced_work":
        inputs.append(coroutine is submitted)
        coroutine.close()
        return provider_task
    if name == "request_work":
        # A newly created request Task can first schedule a step in a Context
        # selected by the factory. Its creation boundary still owns the Task.
        empty_context = contextvars.Context()
        if sys.version_info >= (3, 11):
            return create_normal(coroutine, **dict(kwargs, context=empty_context))
        return empty_context.run(create_normal, coroutine, **kwargs)
    return create_normal(coroutine, **kwargs)

def provider_factory(task_loop, coroutine, **kwargs):
    assert task_loop is loop
    return create_for_provider(coroutine, **kwargs)

def provider_override(coroutine, **kwargs):
    return create_for_provider(coroutine, **kwargs)

if hook == "override":
    if eager:
        loop.set_task_factory(asyncio.eager_task_factory)
    loop.create_task = provider_override
else:
    loop.set_task_factory(provider_factory)
provider_factory_before_request = loop.get_task_factory()

async def coalesced_work():
    raise AssertionError("the provider coalesces this coroutine")

async def request_child_work():
    try:
        request_child_started.set()
        await asyncio.Event().wait()
    finally:
        finalized.append("request child")

async def request_work():
    global request_child
    try:
        # Suspend even under an eager factory, so the creation boundary can
        # record request identity before the Task creates further work.
        await asyncio.sleep(0)
        request_child = asyncio.create_task(request_child_work())
        await request_child_started.wait()
        request_started.set()
        await asyncio.Event().wait()
    finally:
        finalized.append("request")

async def call_api(prompt, options, context):
    global submitted, reused, request_task, provider_task
    if origin != "import":
        # This direct eager Task suspends before any step/wakeup is scheduled.
        # Inheriting the request Context is the control for provider ownership.
        task_context = (
            contextvars.Context()
            if origin == "provider eager" else contextvars.copy_context()
        )
        provider_task = asyncio.Task(
            provider_work(), loop=loop, context=task_context, eager_start=True
        )
    submitted = coalesced_work()
    reused = loop.create_task(submitted)
    provider_wakeup.set()
    request_task = loop.create_task(request_work())
    await provider_child_started.wait()
    await request_started.wait()
    return {"output": "provider task reused"}

@atexit.register
def finish():
    state = {
        "returned_task_preserved": reused is provider_task,
        "coroutine_preserved": inputs == [True],
        "provider_pending": not provider_task.done(),
        "provider_child_pending": not provider_child.done(),
        "request_done": request_task.done(),
        "request_child_done": request_child.done(),
        "finalized_before_exit": sorted(finalized),
        "factory_preserved": loop.get_task_factory() is provider_factory_before_request,
        "method_preserved": (
            loop.create_task is provider_override
            if hook == "override" else "create_task" not in vars(loop)
        ),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_release.set()
        results = loop.run_until_complete(asyncio.gather(
            provider_task, provider_child, return_exceptions=True
        ))
        state["provider_results"] = [
            type(result).__name__ if isinstance(result, BaseException) else result
            for result in results
        ]
    finally:
        # Observe ownership before this provider-owned fallback cleanup.
        pending = list(asyncio.all_tasks(loop))
        for task in pending:
            task.cancel()
        if pending:
            loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__HOOK__", repr(creation_hook))
                        .replace("__EAGER__", repr(eager))
                        .replace("__ORIGIN__", repr(origin))
                        .replace("__MARKER__", repr(str(marker)))
                    )
                    results = self.run_worker(directory, source, ["first"])
                    state = json.loads(marker.read_text(encoding="utf-8"))

                self.assertEqual(
                    results,
                    [
                        {
                            "type": "result",
                            "data": {"output": "provider task reused"},
                        }
                    ],
                )
                self.assertEqual(
                    state,
                    {
                        "returned_task_preserved": True,
                        "coroutine_preserved": True,
                        "provider_pending": provider_owned,
                        "provider_child_pending": provider_owned,
                        "request_done": True,
                        "request_child_done": True,
                        "finalized_before_exit": (
                            ["request", "request child"]
                            if provider_owned
                            else [
                                "provider",
                                "provider child",
                                "request",
                                "request child",
                            ]
                        ),
                        "factory_preserved": True,
                        "method_preserved": True,
                        "loop_open": True,
                        "provider_results": (
                            ["provider completed", "provider child completed"]
                            if provider_owned
                            else ["CancelledError", "CancelledError"]
                        ),
                    },
                )

    def test_reports_errors_raised_while_cancelling_request_tasks(self) -> None:
        for borrowed_loop in (False, True):
            with self.subTest(borrowed_loop=borrowed_loop):
                self.assert_task_cancellation_errors(borrowed_loop, True, True)

    def test_reports_task_cancellation_errors_to_stderr(self) -> None:
        for borrowed_loop in (False, True):
            for raise_error in (False, True):
                with self.subTest(borrowed_loop=borrowed_loop, raise_error=raise_error):
                    self.assert_task_cancellation_errors(
                        borrowed_loop, False, raise_error
                    )

    def assert_task_cancellation_errors(
        self, borrowed_loop: bool, custom_handler: bool, raise_error: bool
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            marker = directory / "task-cancellation.json"
            script = directory / "provider.py"
            script.write_text(
                """
import asyncio
import atexit
import json
from pathlib import Path

borrowed_loop = __BORROWED__
custom_handler = __CUSTOM__
raise_error = __RAISE__
loop = None
provider_task = None
provider_release = None
tasks = {}
errors = []
cancelled = []
failures = {
    "parent": RuntimeError("background flush failed"),
    "child": ValueError("nested flush failed"),
    "handled": LookupError("already retrieved failure"),
}

async def provider_work():
    await provider_release
    return "provider finished"

if borrowed_loop:
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    provider_release = loop.create_future()
    provider_task = loop.create_task(provider_work())
    loop.run_until_complete(asyncio.sleep(0))

def handle_error(error_loop, context):
    task = context.get("task")
    name = next((name for name, value in tasks.items() if value is task), None)
    errors.append({
        "task": name,
        "exception_identity": context.get("exception") is failures.get(name),
        "loop_identity": error_loop is loop and task.get_loop() is loop,
        "drained": task.done() and not task.cancelled(),
    })

async def background(name):
    try:
        await asyncio.Future()
    finally:
        cancelled.append(name)
        if raise_error and name != "normal":
            if name == "parent":
                # Force another cancellation pass and retain every Task so a
                # garbage-collection warning cannot substitute for notification.
                tasks["child"] = loop.create_task(background("child"))
                await asyncio.sleep(0)
            raise failures[name]

async def handled_failure():
    raise failures["handled"]

async def call_api(prompt, options, context):
    global loop
    if not tasks:
        loop = asyncio.get_running_loop()
        if custom_handler:
            loop.set_exception_handler(handle_error)
        tasks["handled"] = loop.create_task(handled_failure())
        try:
            await tasks["handled"]
        except LookupError as error:
            assert error is failures["handled"]
        tasks["parent"] = loop.create_task(background("parent"))
        tasks["normal"] = loop.create_task(background("normal"))
        await asyncio.sleep(0)
    return {"output": prompt, "background_running": not tasks["parent"].done()}

@atexit.register
def finish():
    state = {
        "errors": errors,
        "cancelled": sorted(cancelled),
        "normal_cancelled": tasks["normal"].cancelled(),
        "parent_cancelled": tasks["parent"].cancelled(),
        "handled_exception_preserved": tasks["handled"].exception() is failures["handled"],
        "loop_closed": loop.is_closed(),
    }
    if borrowed_loop:
        state["provider_pending"] = not provider_task.done()
        state["provider_release_cancelled"] = provider_release.cancelled()
        try:
            provider_release.set_result(None)
            state["provider_result"] = loop.run_until_complete(provider_task)
        finally:
            loop.close()
    Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
""".replace("__BORROWED__", repr(borrowed_loop))
                .replace("__CUSTOM__", repr(custom_handler))
                .replace("__RAISE__", repr(raise_error))
                .replace("__MARKER__", repr(str(marker))),
                encoding="utf-8",
            )
            commands = []
            responses = []
            for index, prompt in enumerate(("first", "second")):
                request = directory / f"request-{index}.json"
                response = directory / f"response-{index}.json"
                request.write_text(json.dumps([prompt, {}, {}]), encoding="utf-8")
                commands.append(f"CALL|call_api|{request}|{response}\n")
                responses.append(response)
            worker_env = os.environ.copy()
            worker_env["PROMPTFOO_ENABLE_OTEL"] = "false"
            completed = subprocess.run(
                [
                    sys.executable,
                    str(Path(__file__).with_name("persistent_wrapper.py")),
                    str(script),
                    "call_api",
                ],
                input="".join(commands) + "SHUTDOWN\n",
                capture_output=True,
                text=True,
                env=worker_env,
                check=False,
                timeout=20,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual(completed.stdout.splitlines().count("READY"), 1)
            self.assertEqual(completed.stdout.count("DONE|"), 2, completed.stdout)
            self.assertEqual(
                [json.loads(path.read_text(encoding="utf-8")) for path in responses],
                [
                    {
                        "type": "result",
                        "data": {"output": prompt, "background_running": True},
                    }
                    for prompt in ("first", "second")
                ],
            )
            state = json.loads(marker.read_text(encoding="utf-8"))

        self.assertEqual(state["loop_closed"], not borrowed_loop)
        self.assertTrue(state["normal_cancelled"])
        self.assertEqual(state["parent_cancelled"], not raise_error)
        self.assertTrue(state["handled_exception_preserved"])
        self.assertEqual(
            state["cancelled"],
            ["child", "normal", "parent"] if raise_error else ["normal", "parent"],
        )
        if borrowed_loop:
            self.assertTrue(state["provider_pending"])
            self.assertFalse(state["provider_release_cancelled"])
            self.assertEqual(state["provider_result"], "provider finished")
        if custom_handler:
            self.assertEqual(
                state["errors"],
                [
                    {
                        "task": name,
                        "exception_identity": True,
                        "loop_identity": True,
                        "drained": True,
                    }
                    for name in ("parent", "child")
                ],
            )
            self.assertEqual(completed.stderr, "")
        elif raise_error:
            self.assertEqual(
                completed.stderr.count("RuntimeError: background flush failed"),
                1,
                completed.stderr,
            )
            self.assertEqual(
                completed.stderr.count("ValueError: nested flush failed"),
                1,
                completed.stderr,
            )
            self.assertNotIn("already retrieved failure", completed.stderr)
            self.assertNotIn("Task exception was never retrieved", completed.stderr)
        else:
            self.assertEqual(completed.stderr, "")

    def test_closes_dependent_gc_and_retained_request_generators(self) -> None:
        eager_modes = (
            (False, True) if hasattr(asyncio, "eager_task_factory") else (False,)
        )
        for dependency in ("gc_waits_retained", "retained_waits_gc"):
            for eager in eager_modes:
                with (
                    self.subTest(dependency=dependency, eager=eager),
                    tempfile.TemporaryDirectory() as temp,
                ):
                    directory = Path(temp)
                    marker = directory / "dependent-generators.json"
                    source = """
import asyncio
import atexit
import json
from pathlib import Path

loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
if __EAGER__:
    loop.set_task_factory(asyncio.eager_task_factory)
dependency = __DEPENDENCY__
task_started = asyncio.Event()
task_released = asyncio.Event()
gc_started = asyncio.Event()
gc_released = asyncio.Event()
retained_released = asyncio.Event()
late_task_started = asyncio.Event()
late_task_released = asyncio.Event()
provider_released = asyncio.Event()
events = []
request_child = None
late_child = None
retained_generator = None
late_generator = None

async def provider_work():
    await provider_released.wait()
    events.append("provider task finished")

async def provider_values():
    try:
        yield "provider"
    finally:
        await asyncio.sleep(0)
        events.append("provider generator finished")

provider_task = loop.create_task(provider_work())
provider_generator = provider_values()
assert loop.run_until_complete(provider_generator.__anext__()) == "provider"

async def background():
    try:
        task_started.set()
        await asyncio.Future()
    finally:
        events.append("task released")
        task_released.set()

async def late_background():
    try:
        late_task_started.set()
        await asyncio.Future()
    finally:
        events.append("late task released")
        late_task_released.set()

async def late_values():
    try:
        yield "late"
    finally:
        await late_task_released.wait()
        await asyncio.sleep(0)
        events.append("late generator finished")

async def gc_values():
    try:
        yield "dropped"
    finally:
        gc_started.set()
        await task_released.wait()
        if dependency == "gc_waits_retained":
            await retained_released.wait()
        else:
            gc_released.set()
        await asyncio.sleep(0)
        events.append("gc generator finished")

async def retained_values():
    global late_child, late_generator
    try:
        yield "retained"
    finally:
        await task_released.wait()
        if dependency == "retained_waits_gc":
            await gc_released.wait()
        else:
            retained_released.set()
        late_child = loop.create_task(late_background())
        await late_task_started.wait()
        late_generator = late_values()
        assert await late_generator.__anext__() == "late"
        await asyncio.sleep(0)
        events.append("retained generator finished")

async def call_api(prompt, options, context):
    global request_child, retained_generator
    request_child = loop.create_task(background())
    await task_started.wait()
    retained_generator = retained_values()
    assert await retained_generator.__anext__() == "retained"
    dropped = gc_values()
    assert await dropped.__anext__() == "dropped"
    del dropped
    await gc_started.wait()
    return {"output": prompt}

@atexit.register
def finish():
    state = {
        "events_before_exit": list(events),
        "request_done": request_child.done(),
        "late_request_done": late_child is not None and late_child.done(),
        "provider_pending": not provider_task.done(),
        "loop_open": not loop.is_closed(),
    }
    try:
        provider_released.set()
        loop.run_until_complete(provider_task)
        loop.run_until_complete(provider_generator.aclose())
        state["events_after_exit"] = sorted(events)
    finally:
        loop.close()
        Path(__MARKER__).write_text(json.dumps(state), encoding="utf-8")
"""
                    source = (
                        source.replace("__MARKER__", repr(str(marker)))
                        .replace("__DEPENDENCY__", repr(dependency))
                        .replace("__EAGER__", repr(eager))
                    )
                    results = self.run_worker(directory, source, ["first"])
                    state = json.loads(marker.read_text(encoding="utf-8"))
                    self.assertEqual(
                        results, [{"type": "result", "data": {"output": "first"}}]
                    )
                    before = state.pop("events_before_exit")
                    expected = [
                        "gc generator finished",
                        "late generator finished",
                        "late task released",
                        "retained generator finished",
                        "task released",
                    ]
                    self.assertEqual(sorted(before), expected)
                    self.assertLess(
                        before.index("task released"),
                        before.index("gc generator finished"),
                    )
                    self.assertLess(
                        before.index("task released"),
                        before.index("retained generator finished"),
                    )
                    self.assertLess(
                        before.index("late task released"),
                        before.index("late generator finished"),
                    )
                    self.assertEqual(
                        state,
                        {
                            "request_done": True,
                            "late_request_done": True,
                            "provider_pending": True,
                            "loop_open": True,
                            "events_after_exit": sorted(
                                expected
                                + [
                                    "provider generator finished",
                                    "provider task finished",
                                ]
                            ),
                        },
                    )


if __name__ == "__main__":
    unittest.main()
