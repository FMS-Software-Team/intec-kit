#!/usr/bin/env python3
"""Executable evaluation harness for skills/vt-fastendpoint.

Runs one consumer session per (case, arm) in a fresh temporary workspace:

  1. Copy a fixture app (excluding bin/obj) into <workspace>/app.
  2. For skill arms, copy the skill package into <workspace>/skill/ — evals/**
     and other eval-side artifacts are excluded — so the consumer resolves the
     skill's resources at the identical relative path for every arm.
  3. Invoke the pi coding agent in print/JSON mode with skills, extensions,
     MCP, context files and prompt templates disabled. The skill is supplied
     through the task prompt (an explicit read request against the staged
     copy); --no-skills only disables discovery, not file reads.
  4. After the consumer finishes, copy only its app into a separate clean
     grading workspace, stage the hidden test project alongside it, substitute
     framework/package placeholders, and grade `dotnet test` TRX receipts.
  5. Emit outputs/<run_id>/result.json graded by ak-skill-creator's
     eval_skill.py (kind: json-equals on tests/dotnet-test.json).

Hidden tests and their expectations are not staged for the consumer; only its
app is the task surface. Isolation is logical (fresh directory +
explicit pi isolation flags), not an OS sandbox — the consumer's bash tool is
unconfined, so run arms on a dedicated checkout and treat the holdout split
as compromised if any consumer inspected eval sources.

Usage:
  run_eval.py run --case Fe8SwaggerEmpty --arm original \
      --skill plans/261104-0957-vt-fastendpoint-optimize/original-skill
  run_eval.py run --case Fe5LegacyGetById --arm without_skill
  run_eval.py summarize --output-dir skills/vt-fastendpoint/evals/outputs
  run_eval.py validate
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import xml.etree.ElementTree as ET
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

EVALS_DIR = Path(__file__).resolve().parent
SKILL_DIR = EVALS_DIR.parent
# Skill root is skills/<name>; the repository root is one level higher.
REPO_ROOT = SKILL_DIR.parent.parent

DEFAULT_CASE_FILES = [EVALS_DIR / "evals.json", EVALS_DIR / "evals.holdout.json"]
HIDDEN_CASES_DIR = EVALS_DIR / "hidden-tests" / "cases"
HIDDEN_PROJECT_DIR = EVALS_DIR / "hidden-tests" / "project"
DEFAULT_OUTPUT_DIR = EVALS_DIR / "outputs"
ORIGINAL_SNAPSHOT = REPO_ROOT / "plans" / "261104-0957-vt-fastendpoint-optimize" / "original-skill"
EVAL_SKILL = Path.home() / ".omp" / "agent" / "skills" / "ak-skill-creator" / "scripts" / "eval_skill.py"

DEFAULT_PI = os.environ.get("PI_BIN", "pi")
DEFAULT_MODEL = "openai-codex/gpt-6.1-sol"
DEFAULT_THINKING = "medium"
DEFAULT_TOOLS = "read,bash,edit,write,grep,find,ls"


def load_cases(files):
    cases = {}
    for path in files:
        path = Path(path)
        if not path.is_file():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        for case in data.get("evals", []):
            cid = str(case["id"])
            if cid in cases:
                raise SystemExit(f"Duplicate case id {cid} across case files")
            case["_case_file"] = path.name
            case["_case_path"] = path
            cases[cid] = case
    return cases

ALLOWED_ARMS = ("without_skill", "original", "candidate")

# Fixture-level metadata: target framework + matching Microsoft.AspNetCore.Mvc.Testing.
FIXTURE_META = {
    "fe8-app": {"tfm": "net10.0", "mvc_testing": "10.0.0"},
    "fe5-app": {"tfm": "net8.0", "mvc_testing": "8.0.16"},
}

COPY_EXCLUDE_DIRS = {"bin", "obj", ".git", ".vs", "node_modules", ".venv", "__pycache__", "evals", "outputs"}
COPY_EXCLUDE_FILES = {".DS_Store"}


# --------------------------------------------------------------------------- helpers


def tree_digest(root: Path) -> str:
    """Deterministic sha256 over sorted relpath+content; mirrors eval_contract.skill_digest."""
    digest = hashlib.sha256()
    for file in sorted(root.rglob("*")):
        if file.is_symlink():
            raise ValueError(f"Snapshot contains a symlink: {file}")
        if file.is_file() and "__pycache__" not in file.parts:
            digest.update(file.relative_to(root).as_posix().encode() + b"\0")
            digest.update(file.read_bytes() + b"\0")
    return digest.hexdigest()

def copy_tree(src: Path, dst: Path, exclude_dirs=COPY_EXCLUDE_DIRS):
    for item in sorted(src.rglob("*")):
        rel = item.relative_to(src)
        if any(part in exclude_dirs for part in rel.parts):
            continue
        if item.is_dir():
            continue
        if item.name in COPY_EXCLUDE_FILES or item.is_symlink():
            continue
        target = dst / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)



def guard_skill_source(src: Path):
    """Refuse skill sources that would leak eval-side material into the consumer workspace."""
    if not (src / "SKILL.md").is_file():
        raise SystemExit(f"--skill must point at a directory containing SKILL.md: {src}")
    if src.is_file():
        raise SystemExit("--skill must be a directory, not a file (evals.json is not a skill)")
    evals_src = EVALS_DIR.resolve()
    if src == evals_src or evals_src in src.parents:
        raise SystemExit("--skill must not point inside evals/ (would leak hidden tests/prompts)")
    src_res = src.resolve()
    live_evals_inside_src = src_res / "evals" / "hidden-tests"
    if live_evals_inside_src.is_dir() and src_res != SKILL_DIR:
        # A stray copy of evals inside a non-canonical skill dir would be copied verbatim.
        raise SystemExit(f"--skill directory contains evals/hidden-tests: {src_res}")


def build_prompt(case: dict, arm: str) -> str:
    parts = [
        f"You are working in this directory. The application under test lives in `app/` "
        f"(ASP.NET Core project `Inventory.Api`). Read `app/CONVENTIONS.md` first and follow it.\n",
        "# Task\n",
        case["prompt"].rstrip() + "\n",
    ]
    if arm != "without_skill":
        parts.append(
            "\n# Project skill\n"
            "This repository's FastEndpoints guidance is staged at `skill/SKILL.md` "
            "(its resources are relative to that file). Read it fully with your read tool "
            "before editing code, and apply whatever it prescribes that is relevant to "
            "this task and this project's FastEndpoints version. Consult linked "
            "reference files under `skill/` as needed.\n"
        )
    parts.append(
        "\n# Verification\n"
        "When finished, the project must compile: run `dotnet build app` and fix every "
        "error. Do not leave half-finished work or TODO markers in source files. "
        "IDE/LSP diagnostics may lag behind; `dotnet build` output is authoritative.\n"
    )
    return "\n".join(parts)


def pi_version(pi_bin: str) -> str:
    try:
        out = subprocess.run([pi_bin, "--version"], capture_output=True, text=True, timeout=30)
        return out.stdout.strip() or "unknown"
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"


def dotnet_version() -> str:
    try:
        out = subprocess.run(["dotnet", "--version"], capture_output=True, text=True, timeout=30)
        return out.stdout.strip() or "unknown"
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"


# --------------------------------------------------------------------------- event parsing

def parse_events(events_path: Path) -> dict:
    """Extract metrics from pi --mode json event stream (one JSON object per line)."""
    metrics = {
        "events": 0,
        "parse_errors": 0,
        "tool_calls": None,
        "tokens": None,
        "usage": {k: None for k in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")},
        "effective_provider": None,
        "effective_model": None,
        "thinking_level": None,
        "provider_duration_ms": None,
        "stop_reason": None,
        "cost_amount": None,
        "cost_source": None,
    }
    seen_responses = set()
    tool_starts = 0
    tool_ends = 0
    total_tokens = 0
    provider_ms = 0
    try:
        lines = events_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return metrics
    for line in lines:
        line = line.strip()
        if not line:
            continue
        metrics["events"] += 1
        try:
            event = json.loads(line)
        except ValueError:
            metrics["parse_errors"] += 1
            continue
        etype = event.get("type")
        if etype == "tool_execution_start":
            tool_starts += 1
        elif etype == "tool_execution_end":
            tool_ends += 1
        elif etype == "message_end":
            message = event.get("message") or event
            if message.get("role") != "assistant":
                continue
            response_id = message.get("responseId") or event.get("responseId")
            if response_id:
                if response_id in seen_responses:
                    continue
                seen_responses.add(response_id)
            usage = message.get("usage") or {}
            if usage:
                total_tokens += usage.get("totalTokens") or 0
                mapping = {
                    "input_tokens": ("input", "input_tokens", "inputTokens"),
                    "output_tokens": ("output", "output_tokens", "outputTokens"),
                    "cache_read_tokens": ("cacheRead", "cache_read", "cacheReadTokens"),
                    "cache_write_tokens": ("cacheWrite", "cache_write", "cacheWriteTokens"),
                }
                for out_key, candidates in mapping.items():
                    for cand in candidates:
                        if usage.get(cand) is not None:
                            metrics["usage"][out_key] = (metrics["usage"][out_key] or 0) + usage[cand]
                            break
            cost = usage.get("cost") if usage else None
            if isinstance(cost, dict) and cost.get("total") is not None:
                metrics["cost_amount"] = (metrics["cost_amount"] or 0) + cost["total"]
                metrics["cost_source"] = "provider-reported"
            elif isinstance(cost, (int, float)):
                metrics["cost_amount"] = (metrics["cost_amount"] or 0) + cost
                metrics["cost_source"] = "provider-reported"
            metrics["effective_provider"] = message.get("provider") or metrics["effective_provider"]
            metrics["effective_model"] = message.get("model") or metrics["effective_model"]
            metrics["thinking_level"] = event.get("thinkingLevel") or message.get("thinkingLevel") or metrics["thinking_level"]
            metrics["stop_reason"] = message.get("stopReason") or metrics["stop_reason"]
            provider_ms += message.get("durationMs") or 0
    if tool_starts or tool_ends:
        metrics["tool_calls"] = tool_starts or tool_ends
    if seen_responses or total_tokens:
        metrics["tokens"] = total_tokens
    if provider_ms:
        metrics["provider_duration_ms"] = provider_ms
    return metrics


# --------------------------------------------------------------------------- workspace

def stage_fixture(fixture: str, workspace: Path) -> Path:
    src = EVALS_DIR / "fixtures" / fixture
    if not src.is_dir():
        raise SystemExit(f"Unknown fixture {fixture}: {src} not found")
    dst = workspace / "app"
    copy_tree(src, dst)
    return dst


def stage_skill(arm: str, skill_src: Path | None, workspace: Path) -> tuple[Path | None, str | None]:
    """Copy the skill package into the workspace; returns (staged path, digest)."""
    if arm == "without_skill":
        return None, None
    if skill_src is None:
        skill_src = ORIGINAL_SNAPSHOT if arm == "original" else SKILL_DIR
    skill_src = Path(skill_src).resolve()
    guard_skill_source(skill_src)
    dst = workspace / "skill"
    copy_tree(skill_src, dst)
    return dst, tree_digest(dst)


def stage_tests(case: dict, fixture: str, workspace: Path) -> Path:
    meta = FIXTURE_META[fixture]
    tests = workspace / "tests"
    tests.mkdir(parents=True, exist_ok=True)
    for item in HIDDEN_PROJECT_DIR.iterdir():
        if item.is_dir():
            continue
        target = tests / item.name
        if item.suffix == ".csproj":
            text = item.read_text(encoding="utf-8")
            text = text.replace("__TFM__", meta["tfm"]).replace("__MVCTESTING__", meta["mvc_testing"])
            target.write_text(text, encoding="utf-8")
        else:
            shutil.copy2(item, target)
    case_file = HIDDEN_CASES_DIR / f"{case['id']}.cs"
    if not case_file.is_file():
        raise SystemExit(f"Hidden test source missing for case {case['id']}: {case_file}")
    shutil.copy2(case_file, tests / case_file.name)
    return tests


def run_process(cmd, cwd, stdout, stderr, timeout_s):
    """Reap the whole POSIX process group on timeout, including tool children."""
    proc = subprocess.Popen(cmd, cwd=cwd, stdout=stdout, stderr=stderr,
                            start_new_session=True)
    try:
        return proc.wait(timeout=timeout_s), False
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
        return None, True


# --------------------------------------------------------------------------- consumer + tests

def run_consumer(pi_bin: str, prompt: str, workspace: Path, outdir: Path,
                 model: str, thinking: str, tools: str, timeout_s: int) -> dict:
    events_path = outdir / "consumer.events.jsonl"
    stderr_path = outdir / "consumer.stderr.log"
    cmd = [
        pi_bin, "--model", model, "--thinking", thinking,
        "--print", "--mode", "json", "--no-session",
        "--no-extensions", "--no-mcp", "--no-skills",
        "--no-context-files", "--no-prompt-templates",
        "--tools", tools, "--", prompt,
    ]
    started = dt.datetime.now(dt.timezone.utc)
    with events_path.open("w", encoding="utf-8") as out, stderr_path.open("w", encoding="utf-8") as err:
        returncode, timed_out = run_process(cmd, workspace, out, err, timeout_s)
    ended = dt.datetime.now(dt.timezone.utc)
    return {
        "cmd_head": cmd[:-1] + ["<prompt redacted: see prompt.txt>"],
        "timed_out": timed_out,
        "returncode": returncode,
        "started": started.isoformat(),
        "ended": ended.isoformat(),
        "wall_ms": int((ended - started).total_seconds() * 1000),
        "events_path": events_path,
    }


def run_dotnet_test(tests_dir: Path, outdir: Path, timeout_s: int) -> dict:
    log_path = outdir / "tests" / "dotnet-test.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    results_dir = outdir / "tests" / "results"
    results_dir.mkdir()
    cmd = ["dotnet", "test", str(tests_dir), "-v", "n", "--nologo",
           "--logger", "trx", "--results-directory", str(results_dir.resolve())]
    with log_path.open("w", encoding="utf-8") as log:
        returncode, timed_out = run_process(cmd, tests_dir, log, subprocess.STDOUT, timeout_s)
    total = passed_n = failed_n = skipped_n = None
    reports = list(results_dir.glob("*.trx"))
    if len(reports) == 1:
        try:
            counters = ET.parse(reports[0]).find(".//{*}Counters")
            if counters is not None:
                total = int(counters.attrib["total"])
                passed_n = int(counters.attrib["passed"])
                failed_n = int(counters.attrib["failed"])
                skipped_n = total - int(counters.attrib["executed"])
        except (OSError, ET.ParseError, KeyError, ValueError):
            pass  # Missing or invalid test receipts cannot pass.
    tests_ran = bool(total and total > 0)
    passed = (
        not timed_out
        and returncode == 0
        and tests_ran
        and passed_n == total  # every discovered test passed: no failures, no skips
        and failed_n == 0
        and skipped_n == 0
    )
    detail = {
        "passed": passed,
        "dotnet_exit": returncode,
        "timed_out": timed_out,
        "total": total,
        "passed_count": passed_n,
        "failed_count": failed_n,
        "skipped_count": skipped_n,
        "tests_ran": tests_ran,
        "log": "tests/dotnet-test.log",
    }
    (outdir / "tests" / "dotnet-test.result.json").write_text(
        json.dumps(detail, indent=2) + "\n", encoding="utf-8")
    # Minimal assertion artifact consumed by eval_skill.py json-equals.
    (outdir / "tests" / "dotnet-test.json").write_text(
        json.dumps({"passed": passed}) + "\n", encoding="utf-8")
    return detail


# --------------------------------------------------------------------------- grading

def grade_run(args, case, arm, skill_dir_for_hash, metrics, consumer, status, outdir,
              record_model: str, effective_effort: str | None) -> dict:
    record = None
    grade_error = None
    if EVAL_SKILL.is_file():
        cmd = [
            sys.executable, str(EVAL_SKILL), "grade", str(case["_case_path"]),
            "--case-id", str(case["id"]),
            "--outputs", str(outdir),
            "--run-id", args.run_id,
            "--variant", arm,
            "--model", record_model,
            "--runtime", f"pi {args.pi_version}",
            "--status", status,
        ]
        if skill_dir_for_hash is not None:
            cmd += ["--skill", str(skill_dir_for_hash)]
        for cli_name, value in (
            ("--tokens", metrics.get("tokens")),
            ("--duration-ms", consumer.get("wall_ms") if consumer else None),
            ("--tool-calls", metrics.get("tool_calls")),
        ):
            if value is not None:
                cmd += [cli_name, str(value)]
        if metrics.get("usage"):
            usage = metrics["usage"]
            observations = {
                "effective_effort": effective_effort,
                "usage": {
                    "input_tokens": usage.get("input_tokens"),
                    "output_tokens": usage.get("output_tokens"),
                    "cache_read_tokens": usage.get("cache_read_tokens"),
                    "cache_write_tokens": usage.get("cache_write_tokens"),
                    "source": "pi --mode json assistant message_end events",
                    "semantics": "sum over unique responseId assistant messages in consumer stream",
                },
                # Provider cost totals are estimates without a pricing date;
                # the contract requires pricing_date for amounts, so cost is omitted.
                "cost": {},
            }
            obs_path = outdir / "observations.json"
            obs_path.write_text(json.dumps(observations, indent=2) + "\n", encoding="utf-8")
            cmd += ["--observations", str(obs_path)]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            try:
                record = json.loads(proc.stdout)
            except ValueError:
                grade_error = f"eval_skill.py produced non-JSON output: {proc.stdout[:500]} {proc.stderr[:500]}"
            if record is not None and record.get("error"):
                grade_error = record["error"]
                record = None
        except (OSError, subprocess.TimeoutExpired) as exc:
            grade_error = f"eval_skill.py invocation failed: {exc}"
    else:
        grade_error = f"eval_skill.py not found at {EVAL_SKILL}"

    if record is None:
        # Fallback record matching the eval_skill record contract, without grader checks.
        record = {
            "run_id": args.run_id,
            "case_id": str(case["id"]),
            "variant": arm,
            "model": record_model,
            "runtime": f"pi {args.pi_version}",
            "status": status,
            "split": case["split"],
            "skill_sha256": tree_digest(skill_dir_for_hash) if skill_dir_for_hash else None,
            "tokens": metrics.get("tokens"),
            "duration_ms": consumer.get("wall_ms") if consumer else None,
            "tool_calls": metrics.get("tool_calls"),
            "corrections": None,
            "checks": [],
            "grader_error": grade_error,
        }
    elif grade_error:
        record["grader_error"] = grade_error
    return record


# --------------------------------------------------------------------------- main run

def cmd_run(args) -> int:
    case_files = [Path(p) for p in (args.cases or [])] or DEFAULT_CASE_FILES
    cases = load_cases(case_files)
    case = cases.get(args.case)
    if case is None:
        raise SystemExit(f"Unknown case {args.case}; available: {', '.join(sorted(cases))}")
    if args.split and case["split"] != args.split:
        raise SystemExit(f"Case {args.case} is split={case['split']}, --split {args.split} rejects it")

    fixture = case.get("fixture")
    if fixture not in FIXTURE_META:
        raise SystemExit(f"Case {args.case} has no usable 'fixture' field ({fixture!r})")

    arm = args.arm
    if arm == "without_skill" and args.skill:
        raise SystemExit("--skill is meaningless for --arm without_skill")
    if arm == "candidate" and not args.skill:
        skill_source = SKILL_DIR
    elif args.skill:
        skill_source = Path(args.skill).resolve()
    else:
        skill_source = ORIGINAL_SNAPSHOT

    args.pi_version = pi_version(args.pi_bin)
    dotnet_ver = dotnet_version()

    outdir = Path(args.output_dir) / args.run_id
    if outdir.exists():
        raise SystemExit(f"Output directory already exists: {outdir} — refusing to overwrite evidence")
    outdir.mkdir(parents=True)
    workspace = Path(tempfile.mkdtemp(prefix=f"vtfe-eval-{args.case}-{arm}-"))
    grading_workspace = Path(tempfile.mkdtemp(prefix=f"vtfe-grade-{args.case}-"))
    status = "completed"
    notes = []
    consumer = None
    metrics = {"tool_calls": None, "tokens": None, "usage": None, "cost_amount": None, "cost_source": None}
    staged_skill = None
    skill_digest = None
    test_detail = None

    try:
        stage_fixture(fixture, workspace)
        staged_skill, skill_digest = stage_skill(arm, skill_source, workspace)
        prompt = build_prompt(case, arm)
        (outdir / "prompt.txt").write_text(prompt, encoding="utf-8")

        if args.prepare_only:
            notes.append("--prepare-only: staged fixture/skill/prompt; consumer and tests skipped")
            status = "blocked"
        else:
            try:
                if not args.skip_consumer:
                    consumer = run_consumer(
                        args.pi_bin, prompt, workspace, outdir,
                        args.model, args.thinking, args.tools,
                        args.consumer_timeout,
                    )
                    metrics.update(parse_events(consumer["events_path"]))
                    if consumer["timed_out"]:
                        status = "blocked"
                        notes.append(f"consumer timed out after {args.consumer_timeout}s")
                    elif consumer["returncode"] != 0:
                        status = "blocked"
                        notes.append(f"consumer exited with code {consumer['returncode']}")
                    elif metrics.get("tokens") is None:
                        status = "blocked"
                        notes.append("consumer produced no assistant message_end events (provider failure or crash)")
                    elif metrics.get("stop_reason") not in (None, "stop", "end_turn", "toolUse", "tool_use"):
                        status = "blocked"
                        notes.append(f"consumer ended with stopReason={metrics['stop_reason']!r} (provider-side abort/error)")
                    elif metrics.get("effective_model") is None:
                        status = "blocked"
                        notes.append("consumer emitted usage but no effective model identity; cannot attribute run")
                else:
                    notes.append("--skip-consumer: tests run against pristine fixture")
                    status = "blocked"

                if status == "completed" or args.test_anyway or args.skip_consumer:
                    # Consumer-owned parent build files or planted tests must not
                    # participate in the hidden project's build/discovery.
                    copy_tree(workspace / "app", grading_workspace / "app")
                    tests_dir = stage_tests(case, fixture, grading_workspace)
                    test_detail = run_dotnet_test(tests_dir, outdir, args.test_timeout)
                    if test_detail["timed_out"]:
                        status = "blocked"
                        notes.append(f"dotnet test timed out after {args.test_timeout}s")
                    elif test_detail["dotnet_exit"] is not None and not test_detail["tests_ran"]:
                        status = "blocked"
                        notes.append("dotnet test ran zero tests (build or discovery failure)")
            except SystemExit:
                raise
            except Exception as exc:  # noqa: BLE001 - harness failure must still produce a record
                status = "blocked"
                notes.append(f"harness error: {type(exc).__name__}: {exc}")

        effective_provider = metrics.get("effective_provider")
        effective_model = metrics.get("effective_model")
        if effective_provider and effective_model:
            record_model = f"{effective_provider}/{effective_model}"
        elif effective_model:
            record_model = effective_model
        else:
            record_model = args.model  # no observation (blocked run): requested model, recorded in notes
        record = grade_run(args, case, arm,
                           staged_skill if staged_skill else None,
                           metrics, consumer or {}, status, outdir,
                           record_model, metrics.get("thinking_level"))
        record.update({
            "harness": {
                "fixture": fixture,
                "case_file": case["_case_file"],
                "pi_version": args.pi_version,
                "dotnet_version": dotnet_ver,
                "requested_model": args.model,
                "consumer_cmd": consumer["cmd_head"] if consumer else None,
                "runner_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                "thinking": args.thinking,
                "tools": args.tools,
                "workspace": str(workspace) if args.keep_workspace else None,
                "workspace_removed": not args.keep_workspace,
                "isolation": "fresh consumer workspace and separate clean grading workspace; pi discovery disabled; logical isolation only (no OS sandbox)",
                "effective_provider": metrics.get("effective_provider"),
                "effective_model": metrics.get("effective_model"),
                "thinking_level": metrics.get("thinking_level"),
                "stop_reason": metrics.get("stop_reason"),
                "provider_duration_ms": metrics.get("provider_duration_ms"),
                "provider_cost_estimate": metrics.get("cost_amount"),
                "skill_source": str(skill_source) if arm != "without_skill" else None,
                "skill_staged": "skill/" if staged_skill else None,
                "notes": notes,
            },
        })
        if test_detail is not None:
            record["harness"]["dotnet_test"] = {k: v for k, v in test_detail.items() if k != "log"}
        if args.save_app:
            app_snapshot = outdir / "app-after-consumer"
            copy_tree(workspace / "app", app_snapshot)
            record["harness"]["app_snapshot"] = "app-after-consumer/"

        (outdir / "result.json").write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps({
            "run_id": args.run_id, "case": args.case, "arm": arm,
            "status": record["status"],
            "passed": all(c["passed"] is True for c in record.get("checks", [])) if record.get("checks") else None,
            "result": str(outdir / "result.json"),
            "workspace": str(workspace) if args.keep_workspace else None,
            "notes": notes,
        }, indent=2))
        return 0 if (record["status"] == "completed" and
                     record.get("checks") and
                     all(c["passed"] is True for c in record["checks"])) else (3 if status == "blocked" else 1)
    finally:
        shutil.rmtree(grading_workspace, ignore_errors=True)
        if not args.keep_workspace:
            shutil.rmtree(workspace, ignore_errors=True)


def cmd_summarize(args) -> int:
    output_dir = Path(args.output_dir)
    records = sorted(output_dir.glob("*/result.json"))
    if not records:
        raise SystemExit(f"No result.json files under {output_dir}")
    if EVAL_SKILL.is_file():
        proc = subprocess.run(
            [sys.executable, str(EVAL_SKILL), "summarize", *map(str, records)],
            capture_output=True, text=True, timeout=120)
        try:
            summary = json.loads(proc.stdout)
        except ValueError:
            summary = {"error": proc.stdout + proc.stderr}
    else:
        grouped = {}
        for rec_path in records:
            try:
                rec = json.loads(rec_path.read_text(encoding="utf-8"))
            except ValueError:
                continue
            key = (rec.get("variant"), rec.get("split"))
            grouped.setdefault(key, []).append({
                "run_id": rec.get("run_id"),
                "case_id": rec.get("case_id"),
                "status": rec.get("status"),
                "checks_passed": all(c.get("passed") is True for c in rec.get("checks", [])) if rec.get("checks") else None,
            })
        summary = {"records": len(records), "groups": {f"{k[0]}/{k[1]}": v for k, v in sorted(grouped.items())},
                   "note": "eval_skill.py unavailable; minimal grouping only"}
    # The upstream summary separates incomplete cost/cache contexts.
    # Pool functional verdicts separately, without cost/efficiency claims.
    quality = {}
    for path in records:
        rec = json.loads(path.read_text(encoding="utf-8"))
        key = (rec["variant"], rec["split"], rec["model"], rec["runtime"],
               rec.get("skill_sha256"), rec.get("observations", {}).get("effective_effort"))
        row = quality.setdefault(key, {
            "variant": key[0], "split": key[1], "model": key[2], "runtime": key[3],
            "skill_sha256": key[4], "effort": key[5], "runs": 0, "passed": 0,
            "blocked": 0, "case_ids": [],
        })
        row["runs"] += 1
        row["passed"] += int(rec["status"] == "completed" and bool(rec["checks"]) and
                             all(check["passed"] is True for check in rec["checks"]))
        row["blocked"] += int(rec["status"] == "blocked")
        row["case_ids"].append(rec["case_id"])
    summary["functional_groups"] = list(quality.values())
    dest = output_dir / "summary.json"
    dest.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(str(dest))
    return 0


def cmd_validate(args) -> int:
    ok = True
    for path in DEFAULT_CASE_FILES:
        if not path.is_file():
            continue
        proc = subprocess.run([sys.executable, str(EVAL_SKILL), "validate", str(path)],
                              capture_output=True, text=True)
        print(f"{path.name}: {proc.stdout.strip()}")
        ok = ok and proc.returncode == 0
    return 0 if ok else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    run = sub.add_parser("run", help="run one (case, arm) evaluation")
    run.add_argument("--case", required=True, help="case id from evals.json / evals.holdout.json")
    run.add_argument("--arm", choices=ALLOWED_ARMS, required=True)
    run.add_argument("--skill", help="skill directory to stage for original/candidate arms "
                     "(default: original snapshot / live skills/vt-fastendpoint)")
    run.add_argument("--cases", nargs="*", help="case files (default: evals.json + evals.holdout.json)")
    run.add_argument("--split", choices=("train", "holdout"), help="require case to belong to this split")
    run.add_argument("--model", default=DEFAULT_MODEL)
    run.add_argument("--thinking", default=DEFAULT_THINKING)
    run.add_argument("--tools", default=DEFAULT_TOOLS)
    run.add_argument("--pi-bin", default=DEFAULT_PI)
    run.add_argument("--output-dir", default=str(DEFAULT_OUTPUT_DIR))
    run.add_argument("--run-id", help="output subdirectory name (default: auto)")
    run.add_argument("--consumer-timeout", type=int, default=1800)
    run.add_argument("--test-timeout", type=int, default=900)
    run.add_argument("--prepare-only", action="store_true",
                     help="stage workspace and prompt, skip consumer and tests (smoke)")
    run.add_argument("--skip-consumer", action="store_true",
                     help="skip consumer; run hidden tests against the pristine fixture (harness smoke)")
    run.add_argument("--test-anyway", action="store_true",
                     help="run hidden tests even when the consumer arm ended blocked")
    run.add_argument("--keep-workspace", action="store_true",
                     help="preserve the temp workspace for inspection")
    run.add_argument("--no-save-app", dest="save_app", action="store_false",
                     help="do not copy post-consumer app sources into the output directory")

    summ = sub.add_parser("summarize", help="aggregate all result.json under an output dir")
    summ.add_argument("--output-dir", default=str(DEFAULT_OUTPUT_DIR))

    sub.add_parser("validate", help="validate case files with eval_skill.py")

    args = parser.parse_args(argv)

    if args.command == "summarize":
        return cmd_summarize(args)
    if args.command == "validate":
        return cmd_validate(args)


    if not args.run_id:
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        args.run_id = f"{stamp}-{args.case}-{args.arm}"
    if (Path(args.output_dir) / args.run_id / "result.json").exists():
        raise SystemExit(f"run_id {args.run_id} already has result.json; pick another --run-id")
    return cmd_run(args)


if __name__ == "__main__":
    raise SystemExit(main())
