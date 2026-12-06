import unittest

import retrieve


class LoadSectionsTest(unittest.TestCase):
    def test_every_section_becomes_one_record(self):
        sections = retrieve.load_sections()
        sources = [s["source"] for s in sections]

        self.assertEqual(len(sources), 13)
        self.assertEqual(len(sources), len(set(sources)))
        self.assertIn("error-codes#E-417", sources)
        record = next(s for s in sections if s["source"] == "warranty#Returns")
        self.assertTrue(record["text"].startswith("Returns. You can return"))
        self.assertNotIn("\n", record["text"])


class RetrieveTest(unittest.TestCase):
    def test_hybrid_finds_a_pasted_error_code(self):
        hits = retrieve.retrieve("E-101", mode="hybrid", top_k=2)

        self.assertEqual(len(hits), 2)
        self.assertEqual(hits[0]["source"], "error-codes#E-101")

    def test_dense_matches_a_paraphrase(self):
        hits = retrieve.retrieve(
            "How do I let visitors use the internet without seeing my camera?",
            mode="dense",
            top_k=1,
        )

        self.assertEqual([h["source"] for h in hits], ["setup#Guest network"])

    def test_hybrid_top_k_above_ten_returns_every_section(self):
        hits = retrieve.retrieve("router", mode="hybrid", top_k=13)

        self.assertEqual(len(hits), 13)

    def test_unknown_mode_is_rejected(self):
        with self.assertRaises(ValueError):
            retrieve.retrieve("E-101", mode="sparse")


class CallApiTest(unittest.TestCase):
    def test_output_lists_sources_in_rank_order(self):
        result = retrieve.call_api(
            "Can I send the router back after two weeks?",
            {"config": {"mode": "hybrid", "topK": 3}},
            {},
        )

        blocks = result["output"].split("\n\n")
        self.assertEqual(len(blocks), 3)
        self.assertTrue(blocks[0].startswith("[warranty#Returns] Returns."))
        self.assertIn("30 days", blocks[0])

    def test_defaults_to_hybrid_top_two(self):
        result = retrieve.call_api("E-417", {}, {})

        self.assertEqual(result["output"].count("\n\n"), 1)
        self.assertTrue(result["output"].startswith("[error-codes#E-417]"))


if __name__ == "__main__":
    unittest.main()
