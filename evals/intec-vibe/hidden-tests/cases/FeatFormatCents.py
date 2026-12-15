import unittest

from ledger import format_cents


class FeatFormatCents(unittest.TestCase):
    def test_formats_positive_cents(self):
        self.assertEqual(format_cents(1234), "$12.34")
        self.assertEqual(format_cents(5), "$0.05")

    def test_formats_zero(self):
        self.assertEqual(format_cents(0), "$0.00")

    def test_formats_negative_cents(self):
        self.assertEqual(format_cents(-5), "-$0.05")


if __name__ == "__main__":
    unittest.main()