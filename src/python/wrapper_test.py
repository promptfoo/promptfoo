import sys
import tempfile
import unittest
import warnings
from pathlib import Path
from unittest.mock import patch

sys.path.append(str(Path(__file__).resolve().parents[1]))
from python import wrapper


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


if __name__ == "__main__":
    unittest.main()
