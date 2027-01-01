"""A Promptfoo assertion that grades a model's program by running it.

The code block in the model's answer goes to OnlineCompiler.io's run-tests endpoint with
the test case's own tests, and the assertion passes when every test passes. Its score is
the share of tests passed, and its reason the API's one-line summary, such as
"2 of 3 sample tests passed. Sample 3 expected 10 but the program printed 9."

Each test case sets two vars: `compiler` (an id from
https://onlinecompiler.io/docs/compilers, such as python-3.14) and `tests`, a JSON list
of {"input", "expected_output"} (JSON text, because Promptfoo turns a list var into one
test case per item). The key comes from ONLINECOMPILER_API_KEY. Standard library only,
so Promptfoo's Python needs nothing installed.
"""

import datetime
import email.utils
import json
import math
import os
import re
import time
import urllib.error
import urllib.request

API_URL = os.environ.get(
    "ONLINECOMPILER_API_URL", "https://api.onlinecompiler.io"
).rstrip("/")
# A refusal for a limit that clears by itself (429: per minute, runs at once) or a
# briefly busy service (503) says how long to wait in Retry-After.
RETRIES = 3
MAX_RETRY_DELAY = 60

_FENCE = re.compile(r"```[^\n`]*\n(.*?)```", re.DOTALL)


def program(output: str) -> str:
    """The first fenced code block of the answer, else the whole answer."""
    found = _FENCE.search(output)
    return found.group(1) if found else output


def _seconds(retry_after: str | None) -> float | None:
    """Seconds to wait from Retry-After, which holds seconds or an HTTP date."""
    if not retry_after:
        return None
    try:
        seconds = float(retry_after)
        return seconds if math.isfinite(seconds) and seconds >= 0 else None
    except ValueError:
        pass
    try:
        when = email.utils.parsedate_to_datetime(retry_after)
    except (TypeError, ValueError):
        return None
    if when.tzinfo is None:
        # A date without a zone (the legacy asctime form) is still GMT.
        when = when.replace(tzinfo=datetime.timezone.utc)
    return max(0.0, when.timestamp() - time.time())


def run_tests(compiler: str, code: str, tests: list) -> dict:
    """POST /api/run-tests/ and return its JSON.

    A 429 or 503 with Retry-After is waited out and sent again, up to RETRIES times.
    """
    body = json.dumps(
        {"compiler": compiler, "code": code, "tests": tests, "scoring": "percent"}
    ).encode()
    request = urllib.request.Request(
        f"{API_URL}/api/run-tests/",
        data=body,
        headers={"Content-Type": "application/json"},
    )
    request.add_unredirected_header(
        "Authorization", os.environ["ONLINECOMPILER_API_KEY"]
    )
    for attempt in range(RETRIES + 1):
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            wait = _seconds(error.headers.get("Retry-After"))
            if (
                error.code in (429, 503)
                and wait is not None
                and wait <= MAX_RETRY_DELAY
                and attempt < RETRIES
            ):
                time.sleep(wait)
                continue
            # Error bodies can echo submitted code or test inputs into eval artifacts.
            raise RuntimeError(
                f"OnlineCompiler.io answered HTTP {error.code}"
            ) from None
    raise RuntimeError("unreachable")


def get_assert(output, context):
    variables = context["vars"]
    tests = variables["tests"]
    if isinstance(tests, str):
        tests = json.loads(tests)
    result = run_tests(variables["compiler"], program(output), tests)
    return {
        "pass": result.get("verdict") == "accepted",
        "score": float(result.get("score", 0)) / 100,
        "reason": result.get("summary") or result.get("verdict", "no verdict"),
    }
