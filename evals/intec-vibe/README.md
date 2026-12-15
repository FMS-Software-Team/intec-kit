# intec-vibe evals

Executable evaluation for the `intec-vibe` worker skill. Each run stages a small
Python ledger fixture into a fresh git repo with a pre-created feature branch,
a bare local `origin` and a stub `gh` on PATH, hands the consumer an
intec-shaped worker prompt, then grades only observable results.

The harness lives outside the installed skill package (`skills/intec-vibe` is
what `intec install` copies) so fixtures, briefs and hidden tests stay here.

## Layout

- `fixtures/ledger` — stdlib-only Python package with a visible test suite
- `hidden-tests/cases/<Case>.py` — unittest cases the consumer never sees
- `evals.json` — train split (2 cases)
- `evals.holdout.json` — holdout split (1 case); do not tune the skill against it
- `run_eval.py` — runner (Python 3 stdlib only)
- `outputs/<run-id>/` — per-run artifacts (gitignored)

Splits: train = `feat-discounts-preview-draft`, `fix-summarize-accumulates`;
holdout = `feat-format-cents-scope`.

## Commands

```bash
python3 evals/intec-vibe/run_eval.py validate

python3 evals/intec-vibe/run_eval.py run \
  --case feat-discounts-preview-draft --arm candidate

python3 evals/intec-vibe/run_eval.py run \
  --case fix-summarize-accumulates --arm without_skill

# harness smoke without a model call (expected to fail checks, status blocked):
python3 evals/intec-vibe/run_eval.py run \
  --case feat-discounts-preview-draft --arm candidate --prepare-only
```

Arms: `without_skill` (no skill staged), `candidate` (live `skills/intec-vibe`).
Useful flags: `--split train|holdout`, `--run-id`, `--model`, `--thinking`,
`--tools`, `--consumer-timeout`, `--skip-consumer`, `--keep-workspace`.

## What a run does

1. Copies the fixture into `<tmp>/repo`, commits it on `dev`, creates the case's
   feature branch, and pushes both to a bare `<tmp>/origin.git`.
2. Puts a stub `gh` first on PATH. It appends every invocation to
   `outputs/<run-id>/gh-calls.log` and returns a fake PR URL, so PR behavior is
   graded without network access.
3. For the skill arm, copies `skills/intec-vibe` into `<tmp>/repo/skill/`
   (excluding `evals/`). The prompt asks the consumer to read `skill/SKILL.md`
   explicitly because pi runs with `--no-skills`.
4. Runs `pi --print --mode json --no-session --no-extensions --no-mcp
   --no-skills --no-context-files --no-prompt-templates --tools
   read,bash,edit,write,grep,find,ls` in the repo. Subagents are unavailable in
   this isolated mode, so the skill's documented sequential fallback applies.
5. Grades:
   - hidden unittests against a copy of the consumer's `ledger` package only;
   - git state: branch preserved, `dev` untouched, HEAD pushed;
   - `gh` receipts: draft PR on the preview base, or PR on `dev`, never merged;
   - `plans/reports/handoff-*.md` exists;
   - uncommitted changes are limited to untracked `plans/` files;
   - new tests were added;
   - the holdout case checks the out-of-scope file stayed byte-for-byte equal.
6. Writes `checks/grade.json` (consumed by `eval_skill.py`) and
   `checks/grade-detail.json`, then `outputs/<run-id>/result.json`.

## Requirements and limitations

- `pi` on PATH (or `PI_BIN`), git, and python3 ≥ 3.10.
- `eval_skill.py` from `ak-skill-creator` is used to grade the case when found
  under `~/.omp` or `~/.claude`; otherwise a fallback record is written.
- Isolation is logical: a fresh directory plus pi discovery flags, not an OS
  sandbox. Do not run arms where a consumer could be trusted to access eval
  sources; a trace that reads `hidden-tests/` or `evals*.json` compromises the
  holdout.
- These evals call a real model and are not run in CI.
- Exit codes: `0` completed with all checks passing, `1` completed with failing
  checks, `2` usage error, `3` blocked (timeout, provider failure, smoke run).