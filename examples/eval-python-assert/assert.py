import re


def get_assert(output: str, context: dict) -> dict:
    words = set(re.findall(r"\w+", output.lower()))
    scores = {
        "banana": int("banana" in words or "bananas" in words),
        "yellow": int("yellow" in words),
    }
    return {
        "pass_": all(scores.values()),
        "score": sum(scores.values()) / len(scores),
        "reason": "Expected banana and yellow",
        "named_scores": scores,
        "component_results": [
            {"pass_": bool(score), "score": score, "reason": f"Expected {word}"}
            for word, score in scores.items()
        ],
    }
