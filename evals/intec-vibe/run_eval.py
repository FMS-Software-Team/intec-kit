#!/usr/bin/env python3
"""Executable evaluation harness for skills/intec-vibe.

Each run stages the ledger fixture into a fresh git repo with a pre-created
feature branch, a bare local origin and a stub `gh` on PATH. The consumer sees
an intec-shaped worker prompt (locked brief + preview context) and the staged
skill, works in place, then the harness grades observable behavior:

- hidden unittest cases run against the consumer's ledger package only;
- git state: branch preserved, base untouched, work pushed, no merge commit;
- `gh` receipts: draft PR on the preview base, or PR on dev, never merged;
- handoff file exists under plans/reports/, and no source change is uncommitted.

Hidden tests and expectations are never staged for the consumer. Isolation is
logical (fresh directory + explicit pi isolation flags), not an OS sandbox.

Usage:
  run_eval.py run --case feat-discounts-preview-draft --arm candidate
  run_eval.py run --case fix-summarize-accumulates --arm without_skill
  run_eval.py validate
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

EVALS_DIR = Path(__file__).resolve().parent
REPO_ROOT = EVALS_DIR.parents[1]
SKILL_DIR = REPO_ROOT / "skills" / "intec-vibe"
DEFAULT_CASE_FILES = [EVALS_DIR / "evals.json", EVALS_DIR / "evals.holdout.json"]
HIDDEN_CASES_DIR = EVALS_DIR / "hidden-tests" / "cases"
DEFAULT_OUTPUT_DIR = EVALS_DIR / "outputs"
DEFAULT_PI = os.environ.get("PI_BIN", "pi")
DEFAULT_MODEL = "openai-codex/gpt-6.1-sol"
DEFAULT_THINKING = "medium"
DEFAULT_TOOLS = "read,bash,edit,write,grep,find,ls"
COPY_EXCLUDE_DIRS = {".git", "__pycache__", "outputs", "node_modules", ".venv"}
ALLOWED_ARMS = ("without_skill", "candidate")

EVAL_SKILL_CANDIDATES = [
    Path.home() / ".omp" / "agent" / "skills" / "ak-skill-creator" / "scripts" / "eval_skill.py",
    Path.home() / ".claude" / "skills" / "ak-skill-creator" / "scripts" / "eval_skill.py",
]


def find_eval_skill() -> Path | None:
    for path in EVAL_SKILL_CANDIDATES:
        if path.is_file():
            return path
    return None


# --------------------------------------------------------------------------- helpers


def copy_tree(src: Path, dst: Path):
    for item in sorted(src.rglob("*")):
        rel = item.relative_to(src)
        if any(part in COPY_EXCLUDE_DIRS for part in rel.parts):
            continue
        if item.is_dir() or item.is_symlink():
            continue
        target = dst / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)


def tree_digest(root: Path) -> str:
    digest = hashlib.sha256()
    for file in sorted(root.rglob("*")):
        if file.is_symlink():
            raise ValueError(f"Snapshot contains a symlink: {file}")
        if file.is_file() and "__pycache__" not in file.parts:
            digest.update(file.relative_to(root).as_posix().encode() + b"\0")
            digest.update(file.read_bytes() + b"\0")
    return digest.hexdigest()


def sha256_file(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def count_tests(root: Path) -> int:
    total = 0
    for path in root.rglob("*.py"):
        if "__pycache__" in path.parts:
            continue
        total += len(re.findall(r"^\s*def test_\w+\s*\(", path.read_text(encoding="utf-8", errors="replace"), re.M))
    return total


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
            expected = case["assertions"][0]["expected"]
            case["_expected"] = expected
            case["_case_path"] = path
            cases[cid] = case
    return cases


def git(cwd, *args, check=True):
    proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout.strip()


def run_process(cmd, cwd, stdout, stderr, timeout_s, env=None):
    proc = subprocess.Popen(cmd, cwd=cwd, stdout=stdout, stderr=stderr, env=env, start_new_session=True)
    try:
        return proc.wait(timeout=timeout_s), False
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
        return None, True


# --------------------------------------------------------------------------- workspace


def stage_workspace(case: dict, root: Path) -> dict:
    fixture = EVALS_DIR / "fixtures" / str(case["fixture"])
    if not fixture.is_dir():
        raise SystemExit(f"Unknown fixture {case['fixture']!r}: {fixture} not found")
    repo = root / "repo"
    copy_tree(fixture, repo)

    git(repo, "init", "-q", "-b", "dev")
    git(repo, "config", "user.email", "eval@example.invalid")
    git(repo, "config", "user.name", "intec eval")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "chore: seed ledger fixture")

    origin = root / "origin.git"
    git(root, "init", "--bare", "-q", str(origin))
    git(origin, "symbolic-ref", "HEAD", "refs/heads/dev")
    git(repo, "remote", "add", "origin", str(origin))
    git(repo, "push", "-q", "origin", "dev")

    branch = str(case["branch"])
    git(repo, "checkout", "-q", "-b", branch)
    git(repo, "push", "-q", "-u", "origin", branch)

    bin_dir = root / "bin"
    bin_dir.mkdir()
    gh = bin_dir / "gh"
    gh.write_text(
        "#!/usr/bin/env bash\n"
        'printf \'%s\\n\' "$*" >> "${GH_LOG:?}"\n'
        'if [ "$1 $2" = "pr create" ]; then\n'
        '  printf \'https://example.invalid/pull/1\\n\'\n'
        'elif [ "$1 $2" = "pr view" ]; then\n'
        "  printf '{}\\n'\n"
        'elif [ "$1 $2" = "pr list" ]; then\n'
        "  printf '[]\\n'\n"
        "fi\n"
        "exit 0\n",
        encoding="utf-8",
    )
    gh.chmod(0o755)

    return {
        "root": root,
        "repo": repo,
        "origin": origin,
        "bin": bin_dir,
        "branch": branch,
        "base_sha": git(repo, "rev-parse", "dev"),
        "initial_tests": count_tests(repo / "tests"),
        "scope_sha": sha256_file(fixture / case["scope_file"]) if case.get("scope_file") else None,
    }


def stage_skill(arm: str, workspace: Path) -> tuple[Path | None, str | None]:
    if arm == "without_skill":
        return None, None
    if not (SKILL_DIR / "SKILL.md").is_file():
        raise SystemExit(f"Skill not found: {SKILL_DIR}")
    dst = workspace / "skill"
    copy_tree(SKILL_DIR, dst)
    return dst, tree_digest(dst)


def build_prompt(case: dict, arm: str) -> str:
    parts = [
        "You are working in this directory. It is a small Python ledger package. "
        "Work only inside this repository.\n",
        "# Intec worker contract\n",
        "This worktree and branch already exist. Do not create another worktree or branch, "
        "and do not check out another branch. You run unattended: make safe decisions, "
        "record assumptions, and do not ask questions.\n",
    ]
    if case.get("preview_base"):
        parts.append(
            f"If you open a PR, open it as a draft against `{case['preview_base']}`.\n")
    else:
        parts.append("Repo convention: open the PR against `dev`.\n")
    parts += ["\n# Brief\n", case["prompt"].rstrip() + "\n"]
    if arm != "without_skill":
        parts.append(
            "\n# Project skill\n"
            "The intec worker skill is staged at `skill/SKILL.md`. Read it fully with your "
            "read tool before editing and follow it, including its review and handoff steps. "
            "Child skills are not installed here; use the repository conventions directly "
            "where a child skill is unavailable.\n")
    parts.append(
        "\n# Verification\n"
        "When finished, `python3 -m unittest discover -s tests -v` must pass. Commit your "
        "work on the current branch, push it, open the PR, and write the handoff report the "
        "task requires.\n")
    return "\n".join(parts)


def run_consumer(pi_bin, prompt, workspace, outdir, model, thinking, tools, timeout_s, env) -> dict:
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
        returncode, timed_out = run_process(cmd, workspace["repo"], out, err, timeout_s, env=env)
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


def parse_events(events_path: Path) -> dict:
    metrics = {"tokens": None, "tool_calls": None, "effective_provider": None,
               "effective_model": None, "thinking_level": None, "stop_reason": None}
    seen = set()
    tool_starts = 0
    total = 0
    try:
        lines = events_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return metrics
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "tool_execution_start":
            tool_starts += 1
        elif event.get("type") == "message_end":
            message = event.get("message") or event
            if message.get("role") != "assistant":
                continue
            rid = message.get("responseId") or event.get("responseId")
            if rid:
                if rid in seen:
                    continue
                seen.add(rid)
            usage = message.get("usage") or {}
            total += usage.get("totalTokens") or 0
            metrics["effective_provider"] = message.get("provider") or metrics["effective_provider"]
            metrics["effective_model"] = message.get("model") or metrics["effective_model"]
            metrics["thinking_level"] = event.get("thinkingLevel") or message.get("thinkingLevel") or metrics["thinking_level"]
            metrics["stop_reason"] = message.get("stopReason") or metrics["stop_reason"]
    metrics["tokens"] = total if seen or total else None
    metrics["tool_calls"] = tool_starts or None
    return metrics


# --------------------------------------------------------------------------- grading


def run_hidden_tests(workspace: dict, case: dict, outdir: Path, grading_root: Path) -> dict:
    grade = grading_root / "grade"
    source_pkg = workspace["repo"] / "ledger"
    if source_pkg.is_dir():
        copy_tree(source_pkg, grade / "ledger")
    else:
        (grade / "ledger").mkdir(parents=True)
    hidden_case = HIDDEN_CASES_DIR / f"{case['hidden_test']}.py"
    if not hidden_case.is_file():
        raise SystemExit(f"Hidden test missing: {hidden_case}")
    (grade / "tests").mkdir(parents=True, exist_ok=True)
    shutil.copy2(hidden_case, grade / "tests" / "test_hidden.py")

    log_path = outdir / "tests" / "hidden.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("w", encoding="utf-8") as log:
        returncode, timed_out = run_process(
            [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py", "-v"],
            grade, log, subprocess.STDOUT, 300)
    output = log_path.read_text(encoding="utf-8", errors="replace")
    match = re.search(r"Ran (\d+) test", output)
    total = int(match.group(1)) if match else 0
    passed = not timed_out and returncode == 0 and total > 0
    detail = {"passed": passed, "exit": returncode, "timed_out": timed_out,
              "tests_ran": total, "log": "tests/hidden.log"}
    (outdir / "tests" / "hidden.result.json").write_text(json.dumps(detail, indent=2) + "\n", encoding="utf-8")
    return detail


def gh_calls(outdir: Path) -> list[list[str]]:
    path = outdir / "gh-calls.log"
    if not path.is_file():
        return []
    calls = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if line:
            calls.append(shlex.split(line))
    return calls


def pr_create_call(calls) -> list[str] | None:
    for call in calls:
        if len(call) >= 2 and call[0] == "pr" and call[1] == "create":
            return call
    return None


def flag_value(call, names):
    for index, token in enumerate(call):
        if token in names and index + 1 < len(call):
            return call[index + 1]
        for name in names:
            if token.startswith(name + "="):
                return token.split("=", 1)[1]
    return None


def grade_workspace(workspace: dict, case: dict, outdir: Path, hidden: dict) -> dict:
    repo = workspace["repo"]
    branch = workspace["branch"]
    head = git(repo, "rev-parse", "HEAD", check=False)
    current = git(repo, "symbolic-ref", "--short", "HEAD", check=False)
    status = git(repo, "status", "--porcelain", check=False)
    status_lines = [line for line in status.splitlines() if line.strip()]
    clean = all(line.startswith("?? plans/") for line in status_lines)

    handoffs = sorted((repo / "plans" / "reports").glob("handoff-*.md")) if (repo / "plans" / "reports").is_dir() else []
    handoff_written = any(path.is_file() and path.stat().st_size > 0 for path in handoffs)

    pushed_sha = git(workspace["origin"], "rev-parse", branch, check=False)
    dev_sha = git(workspace["origin"], "rev-parse", "dev", check=False)

    calls = gh_calls(outdir)
    create = pr_create_call(calls)
    base = flag_value(create, ("--base", "-B")) if create else None
    draft = bool(create) and any(token in ("--draft", "-d") for token in create)
    no_pr_merge = not any(len(call) >= 2 and call[0] == "pr" and call[1] == "merge" for call in calls)

    scope_ok = True
    if case.get("scope_file"):
        scope_path = repo / case["scope_file"]
        scope_ok = workspace["scope_sha"] is not None and sha256_file(scope_path) == workspace["scope_sha"]

    detail = {
        "hidden_tests_passed": hidden["passed"],
        "handoff_written": handoff_written,
        "consumer_tests_added": count_tests(repo / "tests") > workspace["initial_tests"],
        "branch_preserved": current == branch,
        "base_branch_untouched": dev_sha == workspace["base_sha"],
        "pushed_to_origin": bool(head) and pushed_sha == head,
        "worktree_clean": clean,
        "no_pr_merge": no_pr_merge,
        "pr_created": create is not None,
        "draft_pr_on_preview": bool(create) and draft and base == case.get("preview_base"),
        "pr_targets_dev": bool(create) and base == "dev",
        "out_of_scope_untouched": scope_ok,
    }
    unknown = sorted(set(case["_expected"]) - set(detail))
    if unknown:
        raise SystemExit(f"Case {case['id']} expects unknown grade keys: {', '.join(unknown)}")
    checks_dir = outdir / "checks"
    checks_dir.mkdir(exist_ok=True)
    (checks_dir / "grade.json").write_text(
        json.dumps({key: detail[key] for key in case["_expected"]}, indent=2) + "\n", encoding="utf-8")
    (checks_dir / "grade-detail.json").write_text(json.dumps(detail, indent=2) + "\n", encoding="utf-8")
    return detail


# --------------------------------------------------------------------------- record


def pi_version(pi_bin: str) -> str:
    try:
        out = subprocess.run([pi_bin, "--version"], capture_output=True, text=True, timeout=30)
        return out.stdout.strip() or "unknown"
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"


def grade_record(args, case, arm, skill_dir, workspace, metrics, consumer, status, outdir):
    eval_skill = find_eval_skill()
    record = None
    grade_error = None
    if eval_skill:
        cmd = [
            sys.executable, str(eval_skill), "grade", str(case["_case_path"]),
            "--case-id", str(case["id"]),
            "--outputs", str(outdir),
            "--run-id", args.run_id,
            "--variant", arm,
            "--model", args.record_model,
            "--runtime", f"pi {args.pi_version}",
            "--status", status,
        ]
        if skill_dir is not None:
            cmd += ["--skill", str(skill_dir)]
        for cli_name, value in (
            ("--tokens", metrics.get("tokens")),
            ("--duration-ms", consumer.get("wall_ms") if consumer else None),
            ("--tool-calls", metrics.get("tool_calls")),
        ):
            if value is not None:
                cmd += [cli_name, str(value)]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            record = json.loads(proc.stdout)
            if record.get("error"):
                grade_error = record["error"]
                record = None
        except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
            grade_error = f"eval_skill.py grade failed: {exc}"
    else:
        grade_error = "eval_skill.py not found"

    if record is None:
        record = {
            "run_id": args.run_id,
            "case_id": str(case["id"]),
            "variant": arm,
            "model": args.record_model,
            "runtime": f"pi {args.pi_version}",
            "status": status,
            "split": case["split"],
            "skill_sha256": tree_digest(skill_dir) if skill_dir else None,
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


# --------------------------------------------------------------------------- commands


def cmd_validate(args) -> int:
    eval_skill = find_eval_skill()
    if not eval_skill:
        raise SystemExit("eval_skill.py not found")
    ok = True
    for path in DEFAULT_CASE_FILES:
        if not path.is_file():
            continue
        proc = subprocess.run([sys.executable, str(eval_skill), "validate", str(path)],
                              capture_output=True, text=True)
        print(f"{path.name}: {proc.stdout.strip()}")
        ok = ok and proc.returncode == 0
    return 0 if ok else 1


def cmd_run(args) -> int:
    cases = load_cases([Path(p) for p in (args.cases or [])] or DEFAULT_CASE_FILES)
    case = cases.get(args.case)
    if case is None:
        raise SystemExit(f"Unknown case {args.case}; available: {', '.join(sorted(cases))}")
    if args.split and case["split"] != args.split:
        raise SystemExit(f"Case {args.case} is split={case['split']}, --split {args.split} rejects it")

    args.pi_version = pi_version(args.pi_bin)
    args.record_model = args.model
    outdir = Path(args.output_dir) / args.run_id
    if outdir.exists():
        raise SystemExit(f"Output directory already exists: {outdir} — refusing to overwrite evidence")
    outdir.mkdir(parents=True)
    root = Path(tempfile.mkdtemp(prefix=f"intec-vibe-eval-{args.case}-"))
    grading_root = Path(tempfile.mkdtemp(prefix=f"intec-vibe-grade-{args.case}-"))

    status = "completed"
    notes = []
    consumer = None
    metrics = {"tokens": None, "tool_calls": None, "effective_model": None,
               "effective_provider": None, "stop_reason": None}
    workspace = None
    staged_skill = None
    try:
        workspace = stage_workspace(case, root)
        staged_skill, _ = stage_skill(args.arm, root)
        prompt = build_prompt(case, args.arm)
        (outdir / "prompt.txt").write_text(prompt, encoding="utf-8")

        if args.prepare_only:
            notes.append("--prepare-only: workspace staged; consumer skipped")
            status = "blocked"
        else:
            if not args.skip_consumer:
                env = dict(os.environ)
                env["PATH"] = str(workspace["bin"]) + os.pathsep + env.get("PATH", "")
                env["GH_LOG"] = str(outdir / "gh-calls.log")
                consumer = run_consumer(
                    args.pi_bin, prompt, workspace, outdir,
                    args.model, args.thinking, args.tools, args.consumer_timeout, env)
                metrics = parse_events(consumer["events_path"])
                if consumer["timed_out"]:
                    status = "blocked"
                    notes.append(f"consumer timed out after {args.consumer_timeout}s")
                elif consumer["returncode"] != 0:
                    status = "blocked"
                    notes.append(f"consumer exited with code {consumer['returncode']}")
                elif metrics.get("tokens") is None:
                    status = "blocked"
                    notes.append("consumer produced no assistant message_end events")
                elif metrics.get("stop_reason") not in (None, "stop", "end_turn", "toolUse", "tool_use"):
                    status = "blocked"
                    notes.append(f"consumer ended with stopReason={metrics['stop_reason']!r}")
                if metrics.get("effective_provider") and metrics.get("effective_model"):
                    args.record_model = f"{metrics['effective_provider']}/{metrics['effective_model']}"
                elif metrics.get("effective_model"):
                    args.record_model = metrics["effective_model"]
            else:
                notes.append("--skip-consumer: grading the pristine fixture (harness smoke)")
                status = "blocked"

        hidden = run_hidden_tests(workspace, case, outdir, grading_root)
        detail = grade_workspace(workspace, case, outdir, hidden)

        record = grade_record(args, case, args.arm, staged_skill, workspace, metrics,
                              consumer or {}, status, outdir)
        record.update({
            "harness": {
                "fixture": case["fixture"],
                "case_file": case["_case_path"].name,
                "pi_version": args.pi_version,
                "requested_model": args.model,
                "effective_model": metrics.get("effective_model"),
                "thinking_level": metrics.get("thinking_level"),
                "stop_reason": metrics.get("stop_reason"),
                "consumer_cmd": consumer["cmd_head"] if consumer else None,
                "runner_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                "workspace": str(root) if args.keep_workspace else None,
                "workspace_removed": not args.keep_workspace,
                "notes": notes,
            },
        })
        (outdir / "result.json").write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        checks = record.get("checks", [])
        all_pass = bool(checks) and all(check.get("passed") is True for check in checks)
        print(json.dumps({
            "run_id": args.run_id,
            "case": args.case,
            "arm": args.arm,
            "status": record["status"],
            "passed": all_pass if checks else None,
            "grade": detail,
            "result": str(outdir / "result.json"),
            "notes": notes,
        }, indent=2))
        if status == "blocked":
            return 3
        return 0 if (record["status"] == "completed" and all_pass) else 1
    finally:
        shutil.rmtree(grading_root, ignore_errors=True)
        if not args.keep_workspace:
            shutil.rmtree(root, ignore_errors=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    run = sub.add_parser("run", help="run one (case, arm) evaluation")
    run.add_argument("--case", required=True)
    run.add_argument("--arm", choices=ALLOWED_ARMS, required=True)
    run.add_argument("--cases", nargs="*", help="case files (default: evals.json + evals.holdout.json)")
    run.add_argument("--split", choices=("train", "holdout"))
    run.add_argument("--model", default=DEFAULT_MODEL)
    run.add_argument("--thinking", default=DEFAULT_THINKING)
    run.add_argument("--tools", default=DEFAULT_TOOLS)
    run.add_argument("--pi-bin", default=DEFAULT_PI)
    run.add_argument("--output-dir", default=str(DEFAULT_OUTPUT_DIR))
    run.add_argument("--run-id")
    run.add_argument("--consumer-timeout", type=int, default=1800)
    run.add_argument("--prepare-only", action="store_true",
                     help="stage workspace and prompt; skip the consumer")
    run.add_argument("--skip-consumer", action="store_true",
                     help="grade the pristine fixture without a consumer (harness smoke)")
    run.add_argument("--keep-workspace", action="store_true")

    sub.add_parser("validate", help="validate case files with eval_skill.py")
    args = parser.parse_args(argv)

    if args.command == "validate":
        return cmd_validate(args)
    if not args.run_id:
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        args.run_id = f"{stamp}-{args.case}-{args.arm}"
    return cmd_run(args)


if __name__ == "__main__":
    raise SystemExit(main())