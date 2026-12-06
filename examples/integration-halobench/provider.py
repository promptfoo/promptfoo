import json
import subprocess
import sys
import tempfile
from pathlib import Path

GENERATOR_VERSION = "synthetic-v1"


def call_api(prompt: str, options: dict, context: dict) -> dict:
    del prompt
    variables = context.get("vars", {})
    seed = variables.get("instanceSeed")
    if (
        variables.get("task") != "synthetic-full-chain"
        or type(seed) is not int
        or seed < 0
    ):
        return {
            "error": "Expected synthetic-full-chain and a nonnegative integer instanceSeed"
        }
    scenario = options.get("config", {}).get("fixture", "completed")
    if scenario not in {"completed", "interrupted", "runner-error", "missing-score"}:
        return {"error": "Unknown synthetic fixture"}
    metadata = {"instanceSeed": seed, "generatorVersion": GENERATOR_VERSION}
    with tempfile.TemporaryDirectory(prefix="promptfoo-synthetic-") as directory:
        command = [
            sys.executable,
            str(Path(__file__).with_name("synthetic_runner.py")),
            "--seed",
            str(seed),
            "--scenario",
            scenario,
            "--log-dir",
            directory,
        ]
        try:
            result = subprocess.run(
                command, capture_output=True, timeout=10, check=False
            )
            if result.returncode:
                return {
                    "error": f"Synthetic runner exited with code {result.returncode}",
                    "metadata": {**metadata, "status": "runner-error"},
                }
            data = json.loads((Path(directory) / "log.json").read_text())
            if data.get("status") != "success":
                return {
                    "error": "Runner did not complete successfully",
                    "metadata": {**metadata, "status": "interrupted"},
                }
            samples = data.get("samples", [])
            if len(samples) != 1 or samples[0].get("id") != str(seed):
                raise ValueError("Unexpected sample selection")
            sample = samples[0]
            if sample.get("error"):
                raise ValueError("Sample has a runner error")
            score = sample.get("scores", {}).get("full_chain", {}).get("value")
            if type(score) not in (int, float) or score not in (0, 1):
                raise ValueError("Missing or invalid full-chain score")
            return {
                "output": f"Synthetic full-chain result: {score}",
                "metadata": {**metadata, "status": "completed", "score": score},
            }
        except subprocess.TimeoutExpired:
            return {
                "error": "Synthetic runner timed out",
                "metadata": {**metadata, "status": "timeout"},
            }
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            return {
                "error": "Invalid or missing synthetic runner result",
                "metadata": {**metadata, "status": "runner-error"},
            }
