import importlib.util
import io
import json
import os
import runpy
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, mock_open, patch

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from python import wrapper

NUMPY_INSTALLED = importlib.util.find_spec("numpy") is not None


class TestWrapper(unittest.TestCase):
    def create_temp_script(self, content: str) -> str:
        """Creates a mock temporary script with the given content.

        Args:
            content: The content of the mock script.

        Returns:
            A string representing the path to the mock script.
        """
        with patch("builtins.open", mock_open(read_data=content)):
            return "/path/to/mock_script.py"

    def test_call_method_sync(self) -> None:
        """Tests the call_method function with a synchronous function.

        This test creates a mock script with a synchronous function,
        patches the necessary modules, and verifies that call_method
        correctly executes the function and returns the expected result.
        """
        script_content = """
def test_function(arg1, arg2):
    return arg1 + arg2
"""
        script_path = self.create_temp_script(script_content)
        with patch("importlib.util.spec_from_file_location") as mock_spec:
            mock_module = MagicMock()
            mock_module.test_function.return_value = 3
            mock_spec.return_value.loader.exec_module.side_effect = lambda m: setattr(
                m, "test_function", mock_module.test_function
            )
            result = wrapper.call_method(script_path, "test_function", 1, 2)
            self.assertEqual(result, 3)

    def test_call_method_async(self) -> None:
        """Tests the call_method function with an asynchronous function.

        This test creates a mock script with an asynchronous function,
        patches the necessary modules and asyncio functions, and verifies
        that call_method correctly executes the async function and returns
        the expected result.
        """
        script_content = """
import asyncio

async def test_async_function(arg1, arg2):
    await asyncio.sleep(0.1)
    return arg1 * arg2
"""
        script_path = self.create_temp_script(script_content)

        # Create a real async function to avoid MagicMock + inspect recursion issues
        async def fake_async(*args):
            return 12

        with patch("importlib.util.spec_from_file_location") as mock_spec:
            mock_spec.return_value.loader.exec_module.side_effect = lambda m: setattr(
                m, "test_async_function", fake_async
            )
            with patch("asyncio.run", return_value=12):
                result = wrapper.call_method(script_path, "test_async_function", 3, 4)
                self.assertEqual(result, 12)

    def test_call_method_nonexistent_script(self) -> None:
        """Tests the call_method function with a nonexistent script.

        This test verifies that call_method raises a FileNotFoundError
        when trying to execute a method from a nonexistent script.
        """
        with self.assertRaises(FileNotFoundError):
            wrapper.call_method("/path/to/nonexistent/script.py", "some_method")

    def test_call_method_with_classmethod(self) -> None:
        """Tests the call_method function with methods that are Python's classmethods or staticmethods.

        This test creates a mock script with a classmethod,
        patches the necessary modules, and verifies that call_method
        correctly executes the classmethod and returns the expected result.
        """
        script_content = """
class TestClass:
    @classmethod
    def test_classmethod(cls, arg1, arg2):
        return arg1 - arg2
"""

        script_path = self.create_temp_script(script_content)
        with patch("importlib.util.spec_from_file_location") as mock_spec:
            mock_module = MagicMock()
            mock_module.TestClass.test_classmethod.return_value = 3
            mock_spec.return_value.loader.exec_module.side_effect = lambda m: setattr(
                m, "TestClass", mock_module.TestClass
            )
            result = wrapper.call_method(
                script_path, "TestClass.test_classmethod", 4, 1
            )
            self.assertEqual(result, 3)

    def _run_wrapper_main(self, script_content: str) -> dict:
        """Runs wrapper.py as a script on a grader that returns script_content's result."""
        with tempfile.TemporaryDirectory() as temp_dir:
            script_path = os.path.join(temp_dir, "grader.py")
            args_path = os.path.join(temp_dir, "args.json")
            output_path = os.path.join(temp_dir, "output.json")
            with open(script_path, "w", encoding="utf-8") as f:
                f.write(script_content)
            with open(args_path, "w", encoding="utf-8") as f:
                json.dump(["positive", {"vars": {}}], f)
            argv = ["wrapper.py", script_path, "get_assert", args_path, output_path]
            # The wrapper puts the script's folder on sys.path; restore it afterwards.
            with (
                patch.object(sys, "argv", argv),
                patch.object(sys, "path", list(sys.path)),
                patch("sys.stdout", new=io.StringIO()),
            ):
                runpy.run_path(wrapper.__file__, run_name="__main__")
            with open(output_path, encoding="utf-8") as f:
                return json.load(f)

    def test_main_writes_numpy_like_values_as_json(self) -> None:
        """A grader may return NumPy scalars, which are not JSON serializable but have tolist()."""
        output = self._run_wrapper_main(
            """
class NumpyLikeValue:
    def __init__(self, value):
        self.value = value

    def tolist(self):
        return self.value


def get_assert(output, context):
    return {"pass": NumpyLikeValue(True), "score": NumpyLikeValue(0.25), "reason": "ok"}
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
    def test_main_writes_numpy_values_as_json(self) -> None:
        output = self._run_wrapper_main(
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
