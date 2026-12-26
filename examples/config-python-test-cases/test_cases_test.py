import unittest

from test_cases import generate_from_csv, generate_simple_tests

TRANSLATION = {
    "source_text": ["Hi"],
    "target_language": ["Spanish"],
    "expected_translation": ["Hola"],
}


class TestGenerators(unittest.TestCase):
    def test_simple_cases_use_default_and_configured_inputs(self):
        self.assertEqual(len(generate_simple_tests()), 4)
        cases = generate_simple_tests({"languages": ["German"], "phrases": ["Welcome"]})
        self.assertEqual(
            [case["vars"] for case in cases],
            [{"text": "Welcome", "target_language": "German"}],
        )

    def test_default_row_limits_keep_the_leading_translations(self):
        rows = generate_from_csv()
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["assert"], [{"type": "contains", "value": "Bonjour"}])
        self.assertEqual(rows[-1]["vars"]["text"], "Goodbye")
        translations = ["Bonjour", "Gracias", "Auf Wiedersehen"]
        for limit, count in [(0, 0), (2, 2), (10, 3), (-1, 2)]:
            with self.subTest(limit=limit):
                rows = generate_from_csv({"max_rows": limit})
                values = [row["assert"][0]["value"] for row in rows]
                self.assertEqual(values, translations[:count])

    def test_csv_columns_supply_prompt_variables_and_grading_value(self):
        (row,) = generate_from_csv({"data": TRANSLATION})
        self.assertEqual(row["vars"], {"text": "Hi", "target_language": "Spanish"})
        self.assertEqual(row["assert"], [{"type": "contains", "value": "Hola"}])

    def test_invalid_data_and_limits(self):
        for config in [
            {"data": {}},
            {"data": {**TRANSLATION, "target_language": []}},
            {"data": {**TRANSLATION, "source_text": "A"}},
            {"max_rows": "2"},
            {"max_rows": False},
        ]:
            with self.subTest(config=config), self.assertRaises(ValueError):
                generate_from_csv(config)


if __name__ == "__main__":
    unittest.main()
