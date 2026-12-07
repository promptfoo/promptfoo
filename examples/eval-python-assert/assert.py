def get_assert(output, context):
    text = output.casefold() if isinstance(output, str) else ""
    words = set(text.split())
    banana = bool(words & {"banana", "bananas"})
    yellow = "yellow" in words
    return {
        "pass_": banana and yellow,
        "score": (int(banana) + int(yellow)) / 2,
        "reason": "Both terms present"
        if banana and yellow
        else "A required term is missing",
        "named_scores": {"banana": int(banana), "yellow": int(yellow)},
        "component_results": [
            {"pass_": banana, "score": int(banana), "reason": "Banana term check"},
            {"pass_": yellow, "score": int(yellow), "reason": "Color term check"},
        ],
    }
