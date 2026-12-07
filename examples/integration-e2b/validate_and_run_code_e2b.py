"""Grade generated Python in an E2B sandbox with outbound internet disabled."""

import ast
import re
import time

from e2b_code_interpreter import Sandbox
from metrics import write_metrics
from precheck import is_unsafe

FENCE_RE = re.compile(r"```(?:\s*python)?\s*\r?\n(.*?)```", re.DOTALL | re.IGNORECASE)

SANDBOX_TIMEOUT_SECONDS = 60
EXECUTION_TIMEOUT_SECONDS = 5


def _extract_function(output: str, fn_name: str) -> str | None:
    """Extract the generated function from fenced code or plain text output."""
    m = FENCE_RE.search(output)
    if m:
        return m.group(1).strip()

    by_name = re.search(
        rf"(def\s+{re.escape(fn_name)}\s*\(.*?\)\s*:[\s\S]*?)(?=\n\s*\n|^```|^class\s+|^def\s+)",
        output,
        re.IGNORECASE | re.MULTILINE,
    )
    if by_name:
        return by_name.group(1).strip()

    any_def = re.search(r"(def\s+\w+\s*\(.*?\)\s*:[\s\S]*)", output)
    if any_def:
        return any_def.group(1).strip()
    return None


def get_assert(output, context):
    task_id = context.get("id", str(time.time()))
    provider = context.get("provider", "unknown")
    if isinstance(provider, dict):
        provider = provider.get("label") or provider.get("id") or "unknown"
    model = context.get("model", "unknown")
    variables = context["vars"]
    started = time.monotonic()

    def result(passed, reason):
        write_metrics(
            task_id,
            provider,
            model,
            passed,
            time.monotonic() - started,
            extra={"reason": reason},
        )
        return {"pass": passed, "score": int(passed), "reason": reason}

    # Candidate code and the invocation share an interpreter. Do not classify
    # expected exceptions there: generated globals can replace the classifier.
    if variables.get("expected_error"):
        return result(
            False,
            "Expected-exception grading is held pending an independent execution boundary",
        )

    function_name = variables["function_name"]
    code = _extract_function(output, function_name)
    if not code:
        return result(False, "No matching Python function found")
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return result(False, "Generated Python is not valid syntax")
    if not any(
        isinstance(node, ast.FunctionDef) and node.name == function_name
        for node in tree.body
    ):
        return result(False, "No matching Python function found")
    if is_unsafe(code):
        return result(False, "Unsafe pattern detected in generated code")

    program = f"{code}\n\nprint({function_name}({variables['test_input']}))\n"
    try:
        # E2B's SDK accepts internet policy when creating the sandbox, and an
        # execution timeout on run_code. CPU/memory limits are template settings,
        # not run_code parameters. Never retry with weaker settings on failure.
        with Sandbox.create(
            allow_internet_access=False, timeout=SANDBOX_TIMEOUT_SECONDS
        ) as sandbox:
            execution = sandbox.run_code(
                program, language="python", timeout=EXECUTION_TIMEOUT_SECONDS
            )
    except Exception:
        return result(
            False, "Sandbox execution failed; inspect the E2B sandbox locally"
        )

    if execution.error:
        return result(False, "Sandbox execution did not complete successfully")

    stdout = "".join(execution.logs.stdout).strip()
    expected = str(variables["expected_output"])
    if stdout == expected:
        return result(True, "Output matched the expected result")
    return result(False, "Output did not match the expected result")
