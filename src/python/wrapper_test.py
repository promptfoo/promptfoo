import importlib.util
import io
import json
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

    def test_rejects_nonfinite_grader_scores(self):
        for value in ("nan", "inf", "-inf"):
            with (
                self.subTest(value=value),
                self.assertRaisesRegex(ValueError, "Out of range float values"),
            ):
                self.run_main(
                    "def get_assert(output, context):\n"
                    f"    return {{'score': float('{value}')}}"
                )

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
