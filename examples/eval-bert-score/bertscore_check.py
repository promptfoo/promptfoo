"""Measure semantic similarity with BERTScore."""

from math import isfinite


def get_assert(output, context):
    """Return best-reference F1; report scoring failures instead of hiding them."""
    if not isinstance(output, str) or not output.strip():
        return {
            "pass": False,
            "score": 0,
            "reason": "BERTScore requires nonempty text output",
        }
    variables = context.get("vars") or {}
    references = variables.get("reference")
    if isinstance(references, str):
        references = [references]
    if (
        not isinstance(references, list)
        or not references
        or not all(
            isinstance(reference, str) and reference.strip() for reference in references
        )
    ):
        return {
            "pass": False,
            "score": 0,
            "reason": "BERTScore requires a nonempty reference string or list of strings",
        }
    try:
        from bert_score import BERTScorer

        scorer = BERTScorer(
            lang="en",
            model_type=variables.get("bertScoreModel"),
            num_layers=variables.get("bertScoreLayers"),
        )
        _, _, f1 = scorer.score([output], [references])
        score = f1.item()
        if not isfinite(score):
            raise ValueError("scorer returned a non-finite F1")
        return score
    except Exception as error:  # noqa: BLE001 - Surface package failures in the result.
        return {
            "pass": False,
            "score": 0,
            "reason": f"BERTScore calculation failed: {error}",
        }
