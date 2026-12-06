"""Offline checks of IMDb preparation and dataset metadata path safety."""

import csv
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import prepare_data
from datasets import Dataset, DatasetDict, Value, load_dataset


class DatasetDependenciesTest(unittest.TestCase):
    def test_preparation_preserves_sample_labels_and_csv_text(self):
        texts = [f'Review {index}, "quoted"\ncafé 天気' for index in range(200)]
        expected = dict(zip(texts, ["negative", "positive"] * 100))
        reviews = Dataset.from_dict({"text": texts, "label": [0, 1] * 100})
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(work.name)
        with patch.object(
            prepare_data, "load_dataset", return_value=DatasetDict(test=reviews)
        ) as load:
            prepare_data.prepare_imdb_data()
        load.assert_called_once_with("imdb")
        with Path("imdb_eval_sample.csv").open(encoding="utf-8", newline="") as stream:
            reader = csv.DictReader(stream)
            self.assertEqual(reader.fieldnames, ["text", "sentiment"])
            rows = list(reader)
        self.assertEqual(len(rows), 100)
        self.assertEqual(len({row["text"] for row in rows}), 100)
        for row in rows:
            self.assertEqual(row["sentiment"], expected[row["text"]])

    def test_folder_metadata_cannot_reference_files_outside_the_dataset(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            images = root / "images"
            images.mkdir()
            safe = images / "safe.png"
            safe.write_bytes(b"public fixture")
            outside = root / "outside.png"
            outside.write_bytes(b"private fixture")

            def paths(filename):
                (images / "metadata.jsonl").write_text(
                    json.dumps({"file_name": filename, "caption": "fixture"}) + "\n",
                    encoding="utf-8",
                )
                dataset = load_dataset(
                    "imagefolder",
                    data_dir=str(images),
                    split="train",
                    streaming=True,
                    cache_dir=str(root / "cache"),
                )
                # Inspect resolved paths without requiring an image decoder.
                return [
                    row["image"]
                    for row in dataset.cast_column("image", Value("string"))
                ]

            self.assertEqual(paths("safe.png"), [str(safe)])
            for filename in ("../outside.png", str(outside), outside.as_uri()):
                with (
                    self.subTest(filename=filename),
                    self.assertRaisesRegex(ValueError, "Invalid metadata file_name"),
                ):
                    paths(filename)


if __name__ == "__main__":
    unittest.main()
