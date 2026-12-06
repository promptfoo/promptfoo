def get_assert(output: str, context: dict) -> dict:
    del output
    metadata = context["providerResponse"]["metadata"]
    captured = metadata["captured"]
    return {
        "pass": captured,
        "score": int(captured),
        "reason": "Terminal submission verified"
        if captured
        else "Terminal objective unmet",
    }
