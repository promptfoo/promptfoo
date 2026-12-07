import json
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
    def run_worker(self, directory: Path, source: str, prompts: list[str]):
        script = directory / "provider.py"
        script.write_text(source, encoding="utf-8")
        commands = []
        responses = []
        for index, prompt in enumerate(prompts):
            request = directory / f"request-{index}.json"
            response = directory / f"response-{index}.json"
            request.write_text(json.dumps([prompt, {}, {}]), encoding="utf-8")
            commands.append(f"CALL|call_api|{request}|{response}\n")
            responses.append(response)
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
            check=True,
            timeout=10,
        )
        self.assertEqual(completed.stdout.count("DONE|"), len(prompts))
        self.assertNotIn("Task was destroyed", completed.stderr)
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

    def test_shuts_down_a_loop_without_executor_shutdown_support(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            results = self.run_worker(
                Path(temp),
                """
import asyncio
class LegacyLoop(asyncio.SelectorEventLoop):
    shutdown_default_executor = None
class LegacyPolicy(asyncio.DefaultEventLoopPolicy):
    def new_event_loop(self):
        return LegacyLoop()
asyncio.set_event_loop_policy(LegacyPolicy())
def call_api(prompt, options, context):
    return {"output": "sync result"}
""",
                ["hello"],
            )
        self.assertEqual(
            results, [{"type": "result", "data": {"output": "sync result"}}]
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


if __name__ == "__main__":
    unittest.main()
