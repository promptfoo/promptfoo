import re


def get_assert(output: str, context: dict) -> dict:
    words = set(re.findall(r"\w+", output.casefold()))
    banana = bool(words & {"banana", "bananas"})
    yellow = "yellow" in words
    return {
        "pass_": banana and yellow,
        "score": (int(banana) + int(yellow)) / 2,
        "reason": "Expected banana and yellow",
        "named_scores": {"banana": int(banana), "yellow": int(yellow)},
        "component_results": [
            {"pass_": banana, "score": int(banana), "reason": "Expected banana"},
            {"pass_": yellow, "score": int(yellow), "reason": "Expected yellow"},
        ],
    }
