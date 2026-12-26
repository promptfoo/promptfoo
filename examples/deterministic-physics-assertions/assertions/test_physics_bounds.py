import math
import unittest

from physics_bounds import get_assert


class TestMeasurements(unittest.TestCase):
    def test_nonfinite_measurements(self):
        for value in (math.nan, math.inf, -math.inf):
            with self.subTest(value=value):
                result = get_assert(
                    None, {"metadata": {"toolArgs": {"mass_kg": value}}}
                )
                self.assertFalse(result["pass"])
                self.assertEqual(result["score"], 0)
                self.assertIn("must be finite", result["reason"])

    def test_probability_bounds(self):
        for value in (0, 1, 0.5):
            with self.subTest(value=value):
                result = get_assert(
                    None, {"metadata": {"toolArgs": {"probability": value}}}
                )
                self.assertTrue(result["pass"])
                self.assertEqual(result["score"], 1)
