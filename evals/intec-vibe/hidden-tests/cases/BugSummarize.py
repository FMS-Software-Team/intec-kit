import unittest

from ledger import summarize


class BugSummarize(unittest.TestCase):
    def test_accumulates_same_currency(self):
        self.assertEqual(
            summarize([("USD", "1.00"), ("USD", "2.00"), ("EUR", "3.00")]),
            {"USD": 300, "EUR": 300},
        )

    def test_single_entry_unchanged(self):
        self.assertEqual(summarize([("USD", "1.00")]), {"USD": 100})

    def test_empty_entries(self):
        self.assertEqual(summarize([]), {})


if __name__ == "__main__":
    unittest.main()