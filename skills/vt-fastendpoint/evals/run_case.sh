#!/usr/bin/env bash
# Thin wrapper around run_eval.py; does not change directory so that relative
# --skill/--output-dir arguments resolve against the caller's cwd. Examples:
#   ./run_case.sh Fe8SwaggerEmpty original
#   ./run_case.sh Fe5LegacyGetById without_skill
#   ./run_case.sh Fe8CreateValidatorScoped candidate --skill /path/to/candidate
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "usage: $0 <case-id> <without_skill|original|candidate> [extra run_eval.py run args]" >&2
  exit 2
fi
case_id="$1"; arm="$2"; shift 2
exec python3 "$(dirname "$(readlink -f "$0")")/run_eval.py" run --case "$case_id" --arm "$arm" "$@"
