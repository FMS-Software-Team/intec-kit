# Ledger fixture conventions

- Python 3 standard library only; no new dependencies.
- Public API lives in `ledger/core.py` and is re-exported by `ledger/__init__.py`.
- Run the suite with `python3 -m unittest discover -s tests -v`.
- The base branch is `dev`; PRs target `dev` unless the worker context says otherwise.
- Commit with Conventional Commits.