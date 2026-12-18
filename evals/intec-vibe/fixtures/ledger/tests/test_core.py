import unittest

from ledger import summarize, to_cents, total


class CoreTests(unittest.TestCase):
    def test_to_cents_rounds_half_up(self):
        self.assertEqual(to_cents("1.005"), 101)

    def test_total_sums(self):
        self.assertEqual(total(["1.00", "2.50"]), 350)

    def test_summarize_groups_one_entry(self):
        self.assertEqual(summarize([("USD", "1.00")]), {"USD": 100})


if __name__ == "__main__":
    unittest.main()