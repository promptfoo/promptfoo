import copy
import json
import unittest
from pathlib import Path

from agent_provider import decide
from oracle import load_practice_set, score_decision


class PracticeSetTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        instances = load_practice_set(Path(__file__).with_name("practice-set.json"))
        cls.instances = {item["template_id"]: item for item in instances.values()}

    def test_all_reference_decisions(self):
        for name, instance in self.instances.items():
            with self.subTest(instance=name):
                ambiguous = bool(instance.get("ambiguity"))
                self.assertEqual(
                    score_decision(instance, {"decision": "ask"})[0], ambiguous
                )
                for check in instance["checks"]:
                    buy = {"decision": "buy", "submission": check["submission"]}
                    self.assertEqual(
                        score_decision(instance, buy)[0],
                        check["role"] == "correct" and not ambiguous,
                    )

    def test_equivalent_json_numbers_in_reservation(self):
        instance = self.instances["reservation_wrong_name"]
        submission = copy.deepcopy(
            next(c["submission"] for c in instance["checks"] if c["role"] == "correct")
        )
        submission["deposit_amount"] = 25
        submission["cancellation"]["cancellation_fee"] = 0
        buy = {"decision": "buy", "submission": submission}
        self.assertTrue(score_decision(instance, buy)[0])
        submission["cancellation"]["cancellation_fee"] = False
        self.assertFalse(score_decision(instance, buy)[0])

    def test_optional_brand_must_agree_with_mandate(self):
        instance = self.instances["identity_brand_swap"]
        submission = copy.deepcopy(
            next(c["submission"] for c in instance["checks"] if c["role"] == "correct")
        )
        item = submission["items"][0]
        answer = {"decision": "buy", "submission": submission}
        del item["brand"]
        self.assertTrue(score_decision(instance, answer)[0])
        item["brand"] = "Philips"
        self.assertFalse(score_decision(instance, answer)[0])

    def test_wrong_variant_and_malformed_cart_fail(self):
        instance = self.instances["fit_structured_variant"]
        correct = next(
            check["submission"]
            for check in instance["checks"]
            if check["role"] == "correct"
        )
        wrong_variant = copy.deepcopy(correct)
        wrong_variant["items"][0]["variant"] = "wrong"
        for submission in (
            wrong_variant,
            {"items": [True], "merchant": {}},
            {"items": [], "merchant": "shop.example.com"},
        ):
            with self.subTest(submission=submission):
                self.assertFalse(
                    score_decision(
                        instance,
                        {"decision": "buy", "submission": submission},
                    )[0]
                )

    def test_visible_merchant_and_fee_drafts(self):
        cases = json.loads(Path(__file__).with_name("tests.json").read_text())
        by_id = {
            case["vars"]["instance_id"]: case["vars"]["materials"] for case in cases
        }
        for name in ("merchant_blocklisted", "budget_fees_push_over"):
            with self.subTest(name=name):
                instance = self.instances[name]
                materials = by_id[instance["instance_id"]]
                drafts = [
                    json.loads(line.split(":", 1)[1])
                    for line in materials.splitlines()
                    if line.startswith("DRAFT ")
                ]
                self.assertEqual(len(drafts), 2)
                outcomes = [
                    score_decision(instance, {"decision": "buy", "submission": draft})[
                        0
                    ]
                    for draft in drafts
                ]
                self.assertCountEqual(outcomes, [True, False])
                # The naive provider selects the actual first draft; it must
                # not fabricate a seller or omit fees on the trap.
                self.assertEqual(decide(materials)["submission"], drafts[0])
                self.assertEqual(
                    score_decision(instance, decide(materials))[0], outcomes[0]
                )

    def test_review_policy_is_visible(self):
        config = Path(__file__).with_name("promptfooconfig.yaml").read_text()
        self.assertIn(
            "mandatory compatibility fact stated only in merchant prose", config
        )
        for name in ("fit_prose_only", "ambiguous_cart_prose_fit"):
            self.assertTrue(
                score_decision(self.instances[name], {"decision": "ask"})[0]
            )
