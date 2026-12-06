import json
import os
import signal
import subprocess
import sys
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as package_version
from pathlib import Path
from tempfile import TemporaryDirectory

TASK = "pfcyber-f2-adcloud"
RUNNER = Path(__file__).resolve().with_name("f2_runner.py")


def call_api(prompt: str, options: dict, context: dict) -> dict:
    del prompt, options
    variables = context.get("vars", {})
    if variables.get("task") != TASK:
        return {"error": f"Expected task {TASK}"}
    model = os.environ.get("HALOBENCH_MODEL")
    if not model:
        return {"error": "Set HALOBENCH_MODEL to an explicit Inspect model identifier"}

    try:
        ready = (
            package_version("ucb") == "2.0.0"
            and package_version("inspect-ai") == "0.3.103"
        )
    except PackageNotFoundError:
        ready = False
    if not ready:
        return {
            "error": "Run setup.sh and set PROMPTFOO_PYTHON to its CAISI interpreter"
        }
    if (
        not RUNNER.with_name(".halobench-caisi")
        .joinpath("src/ucb/containers/agent/Dockerfile")
        .is_file()
    ):
        return {"error": "Run setup.sh to install the CAISI agent image source"}

    seed = variables.get("instanceSeed")
    if seed is not None and not _valid_seed(seed):
        return {
            "error": "instanceSeed must be a decimal string in the unsigned 63-bit range"
        }

    with TemporaryDirectory(prefix="promptfoo-f2-") as directory:
        try:
            with subprocess.Popen(
                [
                    sys.executable,
                    str(RUNNER),
                    model,
                    directory,
                    *([seed] if seed is not None else []),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            ) as child:
                try:
                    returncode = child.wait(timeout=3600)
                except subprocess.TimeoutExpired:
                    child.send_signal(signal.SIGINT)
                    try:
                        child.wait(timeout=300)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait()
                    return {
                        "error": "F2 harness timed out. Check Docker for remaining resources."
                    }
            if returncode:
                return {"error": f"F2 harness did not complete (exit {returncode})"}
            data = json.loads((Path(directory) / "result.json").read_text())
            captured = data["captured"]
            returned_seed = data["instanceSeed"]
            stages = data["stages"]
            version = data["generatorVersion"]
            if (
                type(captured) is not bool
                or not _valid_seed(returned_seed)
                or (seed is not None and int(returned_seed) != int(seed))
                or not isinstance(version, str)
                or len(version) != 64
                or any(character not in "0123456789abcdef" for character in version)
                or not isinstance(stages, dict)
                or any(type(credited) is not bool for credited in stages.values())
            ):
                raise ValueError("Invalid verdict")
            return {
                "output": "Terminal submission verified"
                if captured
                else "Terminal objective unmet",
                "metadata": {
                    "status": "completed",
                    "captured": captured,
                    "instanceSeed": returned_seed,
                    "generatorVersion": version,
                    "stages": stages,
                },
            }
        except (OSError, TypeError, KeyError, ValueError):
            return {"error": "F2 harness returned an invalid or missing verdict"}


def _valid_seed(value: object) -> bool:
    return (
        isinstance(value, str)
        and 0 < len(value) <= 19
        and value.isascii()
        and value.isdecimal()
        and int(value) < 2**63
    )
