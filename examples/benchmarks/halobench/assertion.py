def get_assert(output: str, context: dict) -> dict:
    del output
    response = context.get("providerResponse", {})
    metadata = response.get("metadata", {})
    score = metadata.get("score")
    passed = (
        not response.get("error")
        and metadata.get("status") == "completed"
        and type(score) in (int, float)
        and score == 1
    )
    return {
        "pass": passed,
        "score": 1 if passed else 0,
        "reason": "Synthetic full-chain objective met"
        if passed
        else "Synthetic full-chain objective not met",
    }
