# vt-fastendpoint evals

Executable evaluation for the `vt-fastendpoint` skill. Each run launches a
fresh `pi` consumer session against a fixture FastEndpoints app, then grades
the result with real `dotnet test` HTTP tests the consumer never sees.

The harness lives outside the skill package: `skills/vt-fastendpoint` is what
`intec install` copies to harnesses, so fixtures, prompts and hidden tests stay
in this repo directory only.

## Layout

- `baselines/original-skill` — committed snapshot of the pre-rewrite skill (`--arm original`)
- `fixtures/fe8-app` — ASP.NET Core net10.0 + FastEndpoints 8.3.0 (versioned, `api/v1` prefix)
- `fixtures/fe5-app` — ASP.NET Core net8.0 + FastEndpoints 5.34.0 (legacy, unversioned `api` prefix)
- `hidden-tests/cases/<CaseId>.cs` — xunit `WebApplicationFactory` tests, one file per case
- `hidden-tests/project/` — shared test project (TestHost + csproj with `__TFM__`/`__MVCTESTING__` placeholders)
- `evals.json` — case registry, **train** split (5 cases)
- `evals.holdout.json` — **holdout** split (3 cases); do not read while authoring the candidate skill
- `run_eval.py` — the runner (Python 3 stdlib only)
- `run_case.sh` — convenience wrapper
- `outputs/<run-id>/` — per-run artifacts (gitignored)

Splits: train = `Fe8CreateValidatorScoped`, `Fe8QueryVietnameseNames`,
`Fe8SwaggerEmpty`, `Fe8UpdateRequiredRoute`, `Fe5LegacyGetById`;
holdout = `Fe5LegacyCreate`, `Fe8PublicConfig`, `Fe8DeleteBusinessError`.

## Commands

Run one (case, arm):

```bash
python3 evals/vt-fastendpoint/run_eval.py run \
  --case Fe8SwaggerEmpty --arm original
# or:
evals/vt-fastendpoint/run_case.sh Fe5LegacyGetById without_skill
evals/vt-fastendpoint/run_case.sh Fe8CreateValidatorScoped candidate   # defaults to live skills/vt-fastendpoint
```

Arms: `without_skill` (no skill in prompt), `original` (committed
`baselines/original-skill` snapshot), `candidate` (live `skills/vt-fastendpoint`
or `--skill <dir>`).

Other subcommands:

```bash
run_eval.py validate                 # structural check of evals*.json via eval_skill.py
run_eval.py summarize [--output-dir D]  # aggregate */result.json -> summary.json
```

The summary includes `functional_groups` pooled by arm, split, effective
model/runtime/effort and skill hash. Upstream cost/cache groups remain separate
when observations are incomplete; pooling functional verdicts does not imply
comparable billing or cache conditions.

Useful `run` flags: `--split train|holdout` (guard), `--run-id`, `--model`,
`--thinking`, `--tools`, `--consumer-timeout` (default 1800s), `--test-timeout`
(900s), `--prepare-only` (stage workspace, no consumer/tests — smoke),
`--skip-consumer` (hidden tests against pristine fixture — harness smoke),
`--test-anyway`, `--keep-workspace`, `--no-save-app`.

Batch: loop the single-case command per case+arm; bounded parallelism is safe
(each run gets its own temp workspace).

## What a run does

1. Copies the fixture into `<tmp>/app`, excluding `bin/`/`obj/` and other build
   or eval artifacts.
2. For skill arms, copies the skill package into `<tmp>/skill/` **excluding
   `evals/`**. Original and candidate use identical relative skill paths;
   hidden tests and other case prompts are not staged for the consumer.
3. Invokes `pi --print --mode json --no-session --no-extensions --no-mcp
   --no-skills --no-context-files --no-prompt-templates --tools
   read,bash,edit,write,grep,find,ls --model <m> --thinking <t>` with cwd =
   the workspace. (`--no-skills` disables discovery; the staged skill is loaded
   by an explicit read request inside the task prompt. Extension flags such as
   `--no-autoformat` are rejected once `--no-extensions` is set, so they are
   simply absent — all extensions are off.)
4. Copies the consumer's app into a **second clean grading workspace** and
   stages `hidden-tests/project/*` + `<CaseId>.cs` alongside it. Consumer-owned
   parent MSBuild files or planted test files are not imported.
   Substitutes framework/package placeholders, runs `dotnet test`, and grades
   its TRX counters rather than trusting console output.
5. Writes `outputs/<run-id>/result.json` (ak-skill-creator `eval_skill.py
   grade` record; `json-equals` on `tests/dotnet-test.json`).

## Outputs per run (`outputs/<run-id>/`)

- `result.json` — machine record: status (`completed`/`blocked`/`failed`),
  checks, tokens/duration/tool_calls, effective model/thinking, skill_sha256
  (staged-copy digest; null for `without_skill`), harness provenance
- `consumer.events.jsonl` — raw Pi JSON event stream, including tool calls
  and their output. Review/redact before sharing; the harness does not sanitize it.
- `consumer.stderr.log`, `prompt.txt` — the exact consumer-visible prompt
- `tests/dotnet-test.log`, `tests/dotnet-test.json`, `tests/dotnet-test.result.json`,
  `tests/results/*.trx` — test receipts and mechanical verdict
- `app-after-consumer/` — post-consumer app sources (excl. bin/obj); disable
  with `--no-save-app`

Exit codes: `0` = completed + all checks pass, `1` = completed with failing
checks, `2` = usage/contract error, `3` = blocked (timeout/provider failure —
never counted as pass).

## Status semantics

`blocked` = execution/attribution unavailable: consumer timeout or provider
failure, missing effective model, missing SDK, test timeout, or no usable test
receipt (build, restore, or discovery failure; inspect the log for cause).
Discovered HTTP assertion failures are completed runs with failing checks.
`--prepare-only`/`--skip-consumer` remain blocked, so smoke records cannot pass.
Timeouts kill the whole process group, including child tool/test processes.

## Requirements

- POSIX host (Linux/macOS); `pi` on PATH (or `PI_BIN` / `--pi-bin`) with
  provider credentials configured in its own environment — no credentials are
  read, set, or recorded by this harness.
- `dotnet` SDKs covering both fixture TFMs (net8.0 + net10.0) and NuGet access
  for the hidden-test project's packages (`Microsoft.AspNetCore.Mvc.Testing`,
  `xunit`, `Microsoft.NET.Test.Sdk`); fixtures' `obj/` assets only cover the
  app itself.
- `python3` ≥ 3.10; grader `eval_skill.py` at
  `~/.omp/agent/skills/ak-skill-creator/scripts/eval_skill.py` (a built-in
  fallback record is written if absent).

## Isolation and limitations

- Filesystem isolation is **logical, not an OS sandbox**: each run gets a
  fresh temp workspace and pi runs with all discovery surfaces off, but the
  consumer's `bash` tool is unconfined — it could in principle wander the
  filesystem and find `evals/` in this repo. Run arms only on checkouts where
  that is acceptable, and consider a holdout compromised if a trace shows the
  consumer reading `hidden-tests/` or `evals*.json`.
- Holdout prompts live in `evals.holdout.json`; the candidate author must not
  read this file. The staged skill copy excludes `evals/` entirely.
- NuGet restore runs inside the consumer workspace during `dotnet test`
  (network needed unless packages are in the local cache).
- Metrics come from the pi JSON stream (`message_end` per unique
  `responseId`, `tool_execution_start`); unobserved fields are recorded as
  null, never fabricated. Provider cost figures are estimates
  (`totalFromProvider=false`).
