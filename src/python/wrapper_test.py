import importlib.util
import io
import json
import os
import py_compile
import runpy
import sys
import tempfile
import unittest
import warnings
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.append(str(Path(__file__).resolve().parents[1]))
from python import wrapper

NUMPY_INSTALLED = importlib.util.find_spec("numpy") is not None


class TestMixedCase(unittest.TestCase):
    def test_call_method_rejects_non_python_source(self) -> None:
        """Only Python source extensions may be loaded as executable modules."""
        with tempfile.TemporaryDirectory() as temp_dir:
            text_path = os.path.join(temp_dir, "grader.txt")
            with open(text_path, "w", encoding="utf-8") as script:
                script.write("def grade():\n    return True\n")

            with self.assertRaises(ImportError):
                wrapper.call_method(text_path, "grade")

    def test_call_method_does_not_replace_dangling_mixed_case_symlink(self) -> None:
        """An explicitly requested symlink is not replaced by a lowercase file."""
        with tempfile.TemporaryDirectory() as temp_dir:
            lowercase_path = os.path.join(temp_dir, "grader.py")
            mixed_case_path = os.path.join(temp_dir, "grader.PY")
            with open(lowercase_path, "w", encoding="utf-8") as script:
                script.write("def grade():\n    return 'lowercase'\n")
            try:
                os.symlink(os.path.join(temp_dir, "missing.py"), mixed_case_path)
            except (NotImplementedError, OSError) as error:
                self.skipTest(f"symlinks are unavailable: {error}")

            with self.assertRaises(FileNotFoundError):
                wrapper.call_method(mixed_case_path, "grade")

    def test_call_method_normalizes_mixed_case_extension(self) -> None:
        """A mixed-case reference can resolve an existing lowercase source file."""
        with tempfile.TemporaryDirectory() as temp_dir:
            lowercase_path = os.path.join(temp_dir, "grader.py")
            mixed_case_path = os.path.join(temp_dir, "grader.PY")
            with open(lowercase_path, "w", encoding="utf-8") as script:
                script.write("def grade():\n    return 'lowercase'\n")

            self.assertEqual(wrapper.call_method(mixed_case_path, "grade"), "lowercase")

    def test_call_method_loads_actual_mixed_case_file(self) -> None:
        """An actual mixed-case source file is loaded with SourceFileLoader."""
        with tempfile.TemporaryDirectory() as temp_dir:
            mixed_case_path = os.path.join(temp_dir, "grader.PY")
            with open(mixed_case_path, "w", encoding="utf-8") as script:
                script.write("def grade():\n    return 'mixed-case'\n")

            self.assertEqual(
                wrapper.call_method(mixed_case_path, "grade"), "mixed-case"
            )

    def test_call_method_exposes_cached_global_on_mixed_case_file(self) -> None:
        """Mixed-case modules retain the standard __cached__ global."""
        with tempfile.TemporaryDirectory() as temp_dir:
            mixed_case_path = os.path.join(temp_dir, "grader.PY")
            with open(mixed_case_path, "w", encoding="utf-8") as script:
                script.write("def cached():\n    return __cached__\n")

            self.assertIsNone(wrapper.call_method(mixed_case_path, "cached"))

    def test_call_method_loads_compiled_python_provider(self) -> None:
        """Compiled providers retain importlib's SourcelessFileLoader path."""
        with tempfile.TemporaryDirectory() as temp_dir:
            source_path = os.path.join(temp_dir, "provider.py")
            compiled_path = os.path.join(temp_dir, "provider.pyc")
            with open(source_path, "w", encoding="utf-8") as script:
                script.write("def grade():\n    return 'compiled'\n")
            py_compile.compile(source_path, cfile=compiled_path, doraise=True)

            self.assertEqual(wrapper.call_method(compiled_path, "grade"), "compiled")

    def test_call_method_preserves_distinct_mixed_case_file(self) -> None:
        """Do not substitute or reuse bytecode from a distinct lowercase file."""
        with tempfile.TemporaryDirectory() as temp_dir:
            lowercase_path = os.path.join(temp_dir, "grader.py")
            mixed_case_path = os.path.join(temp_dir, "grader.PY")
            with open(lowercase_path, "w", encoding="utf-8") as script:
                script.write("def grade():\n    return 'lower'\n")

            if os.path.exists(mixed_case_path):
                self.skipTest("filesystem is case-insensitive")

            with open(mixed_case_path, "w", encoding="utf-8") as script:
                script.write("def grade():\n    return 'UPPER'\n")

            timestamp = 1_700_000_000
            os.utime(lowercase_path, (timestamp, timestamp))
            os.utime(mixed_case_path, (timestamp, timestamp))

            self.assertEqual(wrapper.call_method(lowercase_path, "grade"), "lower")

            self.assertEqual(wrapper.call_method(mixed_case_path, "grade"), "UPPER")


class TestWrapper(unittest.TestCase):
    def test_calls_script_functions_with_positional_arguments(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(sys, "path", sys.path.copy()),
            warnings.catch_warnings(),
        ):
            # #6551: Python 3.14 warns when the deprecated detector is used.
            warnings.filterwarnings(
                "error", r".*iscoroutinefunction", DeprecationWarning
            )
            script = Path(directory, "provider.py")
            script.write_text(
                """
def subtract(a, b):
    return a - b

async def divide(a, b):
    return a / b

class Prompt:
    @classmethod
    def render(cls, a, b):
        return f"{cls.__name__}: {a}, {b}"
"""
            )
            for method, expected in [
                ("subtract", 6),
                ("divide", 4),
                ("Prompt.render", "Prompt: 8, 2"),
            ]:
                with self.subTest(method=method):
                    self.assertEqual(
                        wrapper.call_method(script, method, 8, 2), expected
                    )

    def test_missing_script(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(sys, "path", sys.path.copy()),
        ):
            with self.assertRaises(FileNotFoundError):
                wrapper.call_method(Path(directory, "missing.py"), "call_api")

    def run_main(self, grader_source):
        """Runs wrapper.py as a script on a get_assert grader and returns its output."""
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(sys, "path", sys.path.copy()),
            redirect_stdout(io.StringIO()),
        ):
            grader = Path(directory, "grader.py")
            grader.write_text(grader_source)
            args = Path(directory, "args.json")
            args.write_text(json.dumps(["positive", {"vars": {}}]))
            output = Path(directory, "output.json")
            argv = ["wrapper.py", str(grader), "get_assert", str(args), str(output)]
            with patch.object(sys, "argv", argv):
                runpy.run_path(wrapper.__file__, run_name="__main__")
            return json.loads(output.read_text(encoding="utf-8"))

    def test_main_writes_numpy_like_values_as_json(self):
        output = self.run_main(
            """
from types import SimpleNamespace

def get_assert(output, context):
    # NumPy scalars are not JSON serializable, but have tolist().
    return {
        "pass": SimpleNamespace(tolist=lambda: True),
        "score": SimpleNamespace(tolist=lambda: 0.25),
        "reason": "ok",
    }
"""
        )
        self.assertEqual(
            output,
            {
                "type": "final_result",
                "data": {"pass": True, "score": 0.25, "reason": "ok"},
            },
        )

    @unittest.skipUnless(NUMPY_INSTALLED, "numpy is not installed")
    def test_main_writes_numpy_values_as_json(self):
        output = self.run_main(
            """
import numpy as np

def get_assert(output, context):
    hit = (np.array(["positive"]) == output).all()
    return {"pass": hit, "score": np.float32(hit), "reason": "ok"}
"""
        )
        self.assertEqual(output["data"], {"pass": True, "score": 1.0, "reason": "ok"})


if __name__ == "__main__":
    unittest.main()
