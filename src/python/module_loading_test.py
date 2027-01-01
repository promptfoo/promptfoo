import base64
import importlib.machinery
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

WRAPPER_DIR = Path(__file__).resolve().parent


class TestModuleLoading(unittest.TestCase):
    def run_script(self, script, mode, env=None):
        request = Path(script.parent, "request.json")
        if mode == "one-shot":
            output = Path(script.parent, "output.json")
            request.write_text(json.dumps(["hello"]), encoding="utf-8")
            subprocess.run(
                [
                    sys.executable,
                    str(WRAPPER_DIR / "wrapper.py"),
                    str(script),
                    "call_api",
                    str(request),
                    str(output),
                ],
                check=True,
                env=env,
                capture_output=True,
                timeout=15,
            )
            response = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(response["type"], "final_result")
        else:
            request.write_text(
                json.dumps({"functionName": "call_api", "args": ["hello"]}),
                encoding="utf-8",
            )
            file_id = base64.b64encode(str(request).encode("utf-8")).decode("ascii")
            subprocess.run(
                [
                    sys.executable,
                    str(WRAPPER_DIR / "persistent_wrapper.py"),
                    str(script),
                    "call_api",
                ],
                input=f"CALL_FILE|{file_id}\nSHUTDOWN\n",
                text=True,
                check=True,
                env=env,
                capture_output=True,
                timeout=15,
            )
            response = json.loads(request.read_text(encoding="utf-8"))
            self.assertEqual(response["type"], "result", response)

        return response

    def check_frozen_module(self, module_name, check):
        if importlib.machinery.FrozenImporter.find_spec(module_name) is None:
            self.skipTest(f"{module_name} is not frozen in this Python build")

        for mode in ("one-shot", "persistent"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                script = Path(directory, f"{module_name}.py")
                script.write_text(
                    f"""
import importlib
import {module_name}


def call_api(prompt):
    imported = importlib.import_module(__name__)
    return {{
        "output": prompt,
        "frozen": {module_name}.__spec__.origin == "frozen",
        "stdlib_works": {check},
        "same_module": imported.call_api is call_api,
    }}
""",
                    encoding="utf-8",
                )
                response = self.run_script(script, mode)

                self.assertEqual(
                    response["data"],
                    {
                        "output": "hello",
                        "frozen": True,
                        "stdlib_works": True,
                        "same_module": True,
                    },
                )

    def test_same_named_package_and_alias(self):
        for mode in ("one-shot", "persistent"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                directory = Path(directory)
                package = directory / "provider"
                package.mkdir()
                (package / "__init__.py").write_text("", encoding="utf-8")
                (package / "client.py").write_text(
                    'def respond(prompt):\n    return "package: " + prompt\n',
                    encoding="utf-8",
                )
                (directory / "_promptfoo_provider.py").write_text(
                    'LABEL = "existing alias"\n', encoding="utf-8"
                )
                script = directory / "provider.py"
                script.write_text(
                    """
import importlib
from provider.client import respond
from _promptfoo_provider import LABEL

def call_api(prompt):
    return {
        "output": respond(prompt),
        "alias": LABEL,
        "same_module": importlib.import_module(__name__).call_api is call_api,
    }
""",
                    encoding="utf-8",
                )
                self.assertEqual(
                    self.run_script(script, mode)["data"],
                    {
                        "output": "package: hello",
                        "alias": "existing alias",
                        "same_module": True,
                    },
                )

    def test_plain_provider_preserves_importable_name(self):
        for mode in ("one-shot", "persistent"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                script = Path(directory, "provider.py")
                script.write_text(
                    """
import provider

def call_api(prompt):
    return {"output": prompt, "same_module": provider.call_api is call_api}
""",
                    encoding="utf-8",
                )
                self.assertEqual(
                    self.run_script(script, mode)["data"],
                    {"output": "hello", "same_module": True},
                )

    def test_meta_path_package_takes_precedence(self):
        for mode in ("one-shot", "persistent"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                directory = Path(directory)
                package = directory / "redirected"
                package.mkdir()
                (package / "__init__.py").write_text("", encoding="utf-8")
                (package / "client.py").write_text(
                    'def respond(prompt):\n    return "redirected: " + prompt\n',
                    encoding="utf-8",
                )
                (directory / "sitecustomize.py").write_text(
                    """
import importlib.util
import sys
from pathlib import Path

class RedirectFinder:
    def find_spec(self, fullname, path=None, target=None):
        if fullname == "provider":
            return importlib.util.spec_from_file_location(
                fullname, Path(__file__).parent / "redirected" / "__init__.py"
            )
        return None

sys.meta_path.insert(0, RedirectFinder())
""",
                    encoding="utf-8",
                )
                script = directory / "provider.py"
                script.write_text(
                    """
import importlib
from provider.client import respond

def call_api(prompt):
    return {
        "output": respond(prompt),
        "same_module": importlib.import_module(__name__).call_api is call_api,
    }
""",
                    encoding="utf-8",
                )
                env = dict(os.environ, PYTHONPATH=str(directory))
                self.assertEqual(
                    self.run_script(script, mode, env)["data"],
                    {"output": "redirected: hello", "same_module": True},
                )

    def test_dotted_filename_does_not_import_parent_package(self):
        for mode in ("one-shot", "persistent"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                directory = Path(directory)
                package = directory / "example"
                package.mkdir()
                (package / "__init__.py").write_text(
                    'raise RuntimeError("parent must not be imported")\n',
                    encoding="utf-8",
                )
                script = directory / "example.provider.py"
                script.write_text(
                    """
import importlib

def call_api(prompt):
    return {
        "output": prompt,
        "same_module": importlib.import_module(__name__).call_api is call_api,
    }
""",
                    encoding="utf-8",
                )
                self.assertEqual(
                    self.run_script(script, mode)["data"],
                    {"output": "hello", "same_module": True},
                )

    def test_ntpath(self):
        self.check_frozen_module("ntpath", 'ntpath.basename("a/b") == "b"')

    def test_runpy(self):
        self.check_frozen_module("runpy", "callable(runpy.run_path)")


if __name__ == "__main__":
    unittest.main()
