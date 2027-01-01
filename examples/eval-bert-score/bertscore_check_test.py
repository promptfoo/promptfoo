import unittest
from unittest.mock import MagicMock, patch

import bertscore_check


class BertscoreAssertionTest(unittest.TestCase):
    def setUp(self):
        module = MagicMock()
        replacement = patch.dict("sys.modules", bert_score=module)
        replacement.start()
        self.addCleanup(replacement.stop)
        self.factory = module.BERTScorer
        self.score = self.factory.return_value.score

    def grade(self, references="a"):
        return bertscore_check.get_assert(
            "candidate", {"vars": {"reference": references}}
        )

    def assert_failure(self, result, reason):
        self.assertFalse(result["pass"])
        self.assertEqual(result["score"], 0)
        self.assertIn(reason, result["reason"])

    def test_invalid_output_does_not_load_model(self):
        for output in (None, "  ", {"text": "a"}):
            result = bertscore_check.get_assert(output, {"vars": {"reference": "a"}})
            self.assert_failure(result, "output")
        self.factory.assert_not_called()

    def test_batches_references_in_one_call(self):
        for references in ("a", ["a", "b"]):
            self.score.reset_mock()
            self.score.return_value = (None, None, MagicMock(item=lambda: 0.85))
            self.assertEqual(self.grade(references), 0.85)
            expected = [references] if isinstance(references, str) else references
            self.score.assert_called_once_with(["candidate"], [expected])

    def test_invalid_references_do_not_load_dependencies(self):
        with patch.dict("sys.modules", bert_score=None):
            for invalid in (None, "", [], [""], [1], {"text": "a"}):
                self.assert_failure(self.grade(invalid), "nonempty reference")
            self.assert_failure(self.grade(), "bert_score")

    def test_reports_model_and_scoring_failures(self):
        for operation in (self.factory, self.score):
            operation.side_effect = RuntimeError("unavailable")
            self.assert_failure(self.grade(), "unavailable")
            operation.side_effect = None

    def test_rejects_non_finite_f1(self):
        for score in (float("nan"), float("inf")):
            self.score.return_value = (None, None, MagicMock(item=lambda: score))
            self.assert_failure(self.grade(), "non-finite F1")


if __name__ == "__main__":
    unittest.main()
