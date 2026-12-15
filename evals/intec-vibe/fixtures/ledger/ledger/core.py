from decimal import ROUND_HALF_UP, Decimal


def to_cents(value):
    """Convert a decimal string or number to integer cents."""
    return int((Decimal(str(value)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def total(amounts):
    """Return the ledger total in cents."""
    return sum(to_cents(amount) for amount in amounts)


def summarize(entries):
    """Return {currency: total_cents} for (currency, amount) entries."""
    result = {}
    for currency, amount in entries:
        result[currency] = to_cents(amount)
    return result