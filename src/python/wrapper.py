import asyncio
import importlib.machinery
import importlib.util
import inspect
import json
import os
import sys


def _module_name_conflicts(module_name, script_path):
    if (
        module_name in sys.modules
        or module_name in sys.builtin_module_names
        or importlib.machinery.FrozenImporter.find_spec(module_name) is not None
    ):
        return True

    # Respect all normal import finders, including package redirects installed
    # on sys.meta_path. Keep the basename only when it resolves to our file.
    spec = importlib.util.find_spec(module_name)
    if spec is None:
        return False
    if spec.origin is None or spec.submodule_search_locations is not None:
        return True
    return os.path.normcase(os.path.realpath(spec.origin)) != os.path.normcase(
        os.path.realpath(script_path)
    )


def call_method(script_path, method_name, *args):
    script_dir = os.path.dirname(os.path.abspath(script_path))
    module_name = os.path.basename(script_path).rsplit(".", 1)[0]
    # A dotted filename is not a package path; avoid importing a parent package
    # just to check the name. Register it under a private top-level alias.
    if "." in module_name:
        module_name = f"_promptfoo_{module_name.replace('.', '_')}"
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)

    print(f"Importing module {module_name} from {script_dir} ...")

    while _module_name_conflicts(module_name, script_path):
        module_name = f"_promptfoo_{module_name}"

    spec = importlib.util.spec_from_file_location(module_name, script_path)
    script_module = importlib.util.module_from_spec(spec)
    # Register before execution so dataclasses, self-imports, and pickle can resolve it.
    sys.modules[module_name] = script_module
    spec.loader.exec_module(script_module)

    if "." in method_name:
        class_name, classmethod_name = method_name.split(".")
        method_to_call = getattr(getattr(script_module, class_name), classmethod_name)
    else:
        method_to_call = getattr(script_module, method_name)
    if inspect.iscoroutinefunction(method_to_call):
        return asyncio.run(method_to_call(*args))
    else:
        return method_to_call(*args)


def _json_default(value):
    """Let json.dump write NumPy scalars and arrays (np.bool_, np.float32, np.int64,
    ndarray), which providers and graders often return, as plain JSON values."""
    to_list = getattr(value, "tolist", None)
    if callable(to_list):
        return to_list()
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


if __name__ == "__main__":
    script_path = sys.argv[1]
    method_name = sys.argv[2]
    json_path = sys.argv[3]
    output_path = sys.argv[4]
    with open(json_path, "r", encoding="utf-8") as fp:
        data = json.load(fp)

    result = call_method(script_path, method_name, *data)
    with open(output_path, "w", encoding="utf-8") as fp:
        # Ensure Unicode is preserved by using ensure_ascii=False
        json.dump(
            {"type": "final_result", "data": result},
            fp,
            ensure_ascii=False,
            default=_json_default,
        )
