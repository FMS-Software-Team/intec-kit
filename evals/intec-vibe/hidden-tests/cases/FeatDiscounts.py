import unittest

from ledger import apply_discounts


class FeatDiscounts(unittest.TestCase):
    def test_discounts_each_line_in_order(self):
        self.assertEqual(apply_discounts(["10.00", "2.50"], 10), [900, 225])

    def test_rounds_half_up_per_line(self):
        self.assertEqual(apply_discounts(["0.45"], 90), [5])
        self.assertEqual(apply_discounts(["0.44"], 90), [4])

    def test_percent_boundaries(self):
        self.assertEqual(apply_discounts(["10.00"], 0), [1000])
        self.assertEqual(apply_discounts(["10.00"], 100), [0])

    def test_empty_input(self):
        self.assertEqual(apply_discounts([], 10), [])

    def test_invalid_percent(self):
        for percent in (-1, 101):
            with self.assertRaises(ValueError):
                apply_discounts(["1.00"], percent)


if __name__ == "__main__":
    unittest.main()