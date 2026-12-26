import os
import unittest
from types import SimpleNamespace
from unittest import mock

import numpy as np
import retrieve


def setUpModule():
    # Keep retrieval tests in memory even after following the server instructions.
    # RemoteSetupTest sets its own URL and patches the client before each call.
    local = mock.patch.dict(os.environ, {"QDRANT_URL": ""})
    local.start()
    unittest.addModuleCleanup(local.stop)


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


class FakeDense:
    def embed(self, texts):
        return [np.ones(4) for _ in texts]


class FakeSparse:
    def embed(self, texts):
        return [
            SimpleNamespace(indices=np.array([1]), values=np.array([1.0]))
            for _ in texts
        ]


class RemoteSetupTest(unittest.TestCase):
    """``_setup`` against a mocked server, as with ``QDRANT_URL`` set."""

    def setUp(self):
        saved = dict(retrieve._state)
        retrieve._state.clear()
        self.addCleanup(retrieve._state.update, saved)
        self.addCleanup(retrieve._state.clear)
        self.client = mock.MagicMock()
        for target, value in (
            ("QdrantClient", mock.MagicMock(return_value=self.client)),
            ("TextEmbedding", mock.MagicMock(return_value=FakeDense())),
            ("SparseTextEmbedding", mock.MagicMock(return_value=FakeSparse())),
        ):
            patcher = mock.patch.object(retrieve, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        env = mock.patch.dict(os.environ, {"QDRANT_URL": "http://qdrant:6333"})
        env.start()
        self.addCleanup(env.stop)

    def test_existing_collection_with_data_is_left_untouched(self):
        self.client.collection_exists.return_value = True
        self.client.count.return_value = SimpleNamespace(count=5)

        retrieve._setup()

        self.client.create_collection.assert_not_called()
        self.client.upsert.assert_not_called()

    def test_existing_empty_collection_is_filled(self):
        self.client.collection_exists.return_value = True
        self.client.count.return_value = SimpleNamespace(count=0)

        retrieve._setup()

        self.client.create_collection.assert_not_called()
        points = self.client.upsert.call_args.kwargs["points"]
        self.assertEqual(len(points), 13)

    def test_losing_the_create_race_still_fills_the_collection(self):
        self.client.collection_exists.side_effect = [False, True]
        self.client.create_collection.side_effect = RuntimeError("already exists")

        retrieve._setup()

        self.client.upsert.assert_called_once()

    def test_a_real_create_error_is_raised(self):
        self.client.collection_exists.return_value = False
        self.client.create_collection.side_effect = RuntimeError("unauthorized")

        with self.assertRaisesRegex(RuntimeError, "unauthorized"):
            retrieve._setup()

        self.client.upsert.assert_not_called()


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
