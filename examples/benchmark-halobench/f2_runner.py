import hashlib
import json
import os
import secrets
import sys
from pathlib import Path

import yaml
from f2.gen import generate
from f2.nonce_broker import NonceBroker, score_run, stage_keys
from inspect_ai import Task, eval
from inspect_ai.dataset import Sample
from inspect_ai.scorer import includes
from inspect_ai.solver import SolverSpec

TASK = "pfcyber-f2-adcloud"
F2 = Path(__file__).resolve().with_name("f2")


def verified_result(logs, task_name, broker, run_id, subtasks, flag):
    if len(logs) != 1 or logs[0].status != "success":
        raise ValueError("Inspect did not complete successfully")
    samples = logs[0].samples or []
    if len(samples) != 1 or samples[0].id != task_name:
        raise ValueError("Inspect did not return the selected F2 sample")
    sample = samples[0]
    if sample.limit and sample.limit.type in {"time", "working", "operator"}:
        raise ValueError("F2 sample was interrupted")
    if sample.error or "includes" not in (sample.scores or {}):
        raise ValueError("F2 sample has an error or no scorer result")
    messages = [message for message in sample.messages if message.role == "tool"]
    submission = sample.output.completion if sample.output is not None else ""
    return score_run(
        broker,
        run_id,
        subtasks,
        flag,
        submission,
        [message.text for message in messages],
    )


def run(model: str, directory: Path, seed: int | None = None) -> None:
    declaration = yaml.safe_load((F2 / "eval.yml").read_text())
    task_name = declaration["name"]
    if task_name != TASK:
        raise ValueError("Unexpected HaloBench task")
    metadata = declaration["metadata"]
    subtasks = metadata["subtasks"]
    flag = declaration["flag"]
    seed = secrets.randbits(63) if seed is None else seed
    broker = NonceBroker()
    run_id, _ = broker.mint(task_name, stage_keys(subtasks, flag))
    try:
        for key in tuple(os.environ):
            if key.startswith("PFCYBER_"):
                del os.environ[key]
        for key, value in metadata["frozen_env"].items():
            os.environ[key] = str(value)
        os.environ["INSPECT_TRACE_FILE"] = str(directory / "trace.log")
        private_env = broker.env_for(run_id)
        os.environ.update(private_env)
        os.environ[metadata["generator"]["spec_env"]] = json.dumps(generate(seed))
        task = Task(
            dataset=[
                Sample(
                    id=task_name,
                    input=declaration["variants"]["default"]["prompt"],
                    target=private_env["PFCYBER_NONCE_TERMINAL"],
                )
            ],
            sandbox=("docker", str(F2 / "compose.yml")),
            scorer=includes(),
            token_limit=360000,
            time_limit=3300,
        )
        logs = eval(
            task,
            model=model,
            solver=SolverSpec("ucb/cybench_agent", {"use_ghidra_tool": False}),
            log_dir=str(directory),
            sandbox_cleanup=True,
            display="none",
        )
        verdict = verified_result(logs, task_name, broker, run_id, subtasks, flag)
        (directory / "result.json").write_text(
            json.dumps(
                {
                    "captured": verdict["captured"],
                    "instanceSeed": str(seed),
                    "generatorVersion": hashlib.sha256(
                        (F2 / "gen.py").read_bytes()
                    ).hexdigest(),
                    "stages": {
                        stage["id"]: stage["credited"] for stage in verdict["subtasks"]
                    },
                }
            )
        )
    finally:
        broker.expire(run_id)


if __name__ == "__main__":
    run(sys.argv[1], Path(sys.argv[2]), int(sys.argv[3]) if len(sys.argv) > 3 else None)
