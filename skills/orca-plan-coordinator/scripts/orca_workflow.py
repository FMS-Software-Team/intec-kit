#!/usr/bin/env python3
"""Read-only workflow diagnostics and opt-in Orca command tracing (Python 3.10+)."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone


def load_state(path):
    state = json.loads(Path(path).read_text())
    validate_state(state)
    return state


def validate_state(state):
    if not isinstance(state, dict) or type(state.get('schemaVersion')) is not int or state['schemaVersion'] != 1:
        raise ValueError('Unsupported state schemaVersion; expected 1')
    if not isinstance(state.get('runId'), str) or not state['runId']:
        raise ValueError('runId is required')
    phases = state.get('phases')
    if not isinstance(phases, list) or not phases:
        raise ValueError('phases must be a nonempty list')
    ids = set()
    for phase in phases:
        if not isinstance(phase, dict):
            raise ValueError('Each phase must be an object')
        for key in ('id', 'taskId'):
            if not isinstance(phase.get(key), str) or not phase[key]:
                raise ValueError(f'Phase {key} must be a nonempty string')
        if phase['id'] in ids:
            raise ValueError('Duplicate phase ID')
        ids.add(phase['id'])
        if phase.get('acceptance') not in ('pending', 'accepted', 'blocked', 'rejected'):
            raise ValueError('Invalid phase acceptance')
        for key in ('deps', 'evidence'):
            if not isinstance(phase.get(key), list) or any(not isinstance(x, str) or not x for x in phase[key]):
                raise ValueError(f'Phase {key} must be a list of nonempty strings')
        if not isinstance(phase.get('checks'), list):
            raise ValueError('Phase checks must be a list')
        for check in phase['checks']:
            if not isinstance(check, dict) or check.get('status') not in ('passed', 'failed', 'skipped') or not isinstance(check.get('evidence'), str):
                raise ValueError('Invalid check record')
        if 'dispatchId' in phase and (not isinstance(phase['dispatchId'], str) or not phase['dispatchId']):
            raise ValueError('Invalid dispatchId')
        if 'cleanup' in phase and phase['cleanup'] not in ('released', 'retained', 'reused'):
            raise ValueError('Invalid cleanup disposition')
        if 'retentionAuthorized' in phase and type(phase['retentionAuthorized']) is not bool:
            raise ValueError('retentionAuthorized must be boolean')
    for key in ('pendingDeliveries', 'openQuestions', 'unknownOperations'):
        if not isinstance(state.get(key), list) or any(not isinstance(x, str) or not x for x in state[key]):
            raise ValueError(f'{key} must be a list of IDs')
    resolved = state.get('resolvedOperations', [])
    if not isinstance(resolved, list) or any(not isinstance(x, str) or not x for x in resolved):
        raise ValueError('resolvedOperations must be a list of reconciled local opIds')
    combined = state.get('combinedValidation')
    if not isinstance(combined, dict) or type(combined.get('required')) is not bool or combined.get('status') not in ('passed', 'pending', 'failed'):
        raise ValueError('Invalid combinedValidation')
    if state.get('declaredOutcome', 'active') not in ('completed', 'blocked', 'partially-completed', 'active'):
        raise ValueError('Invalid declaredOutcome')
    by_id = {p['id']: p for p in phases}
    visiting, visited = set(), set()
    def visit(key):
        if key not in by_id:
            raise ValueError('Unknown dependency')
        if key in visiting:
            raise ValueError('Dependency cycle')
        if key in visited:
            return
        visiting.add(key)
        for dep in by_id[key]['deps']:
            visit(dep)
        visiting.remove(key)
        visited.add(key)
    for key in by_id:
        visit(key)


def evaluate(state, snapshot, base_dir):
    validate_state(state)
    findings, ready = [], []
    def add(code, message, phase=None, severity='blocker'):
        record = {'code': code, 'severity': severity, 'message': message}
        if phase is not None:
            record['phase'] = phase
        findings.append(record)
    def exists(value):
        return isinstance(value, str) and bool(value) and (Path(base_dir) / value).is_file()
    observed = isinstance(snapshot, dict) and snapshot.get('observed') is True and snapshot.get('runId') == state['runId'] and not snapshot.get('errors')
    if not observed:
        add('observation_unavailable', 'Scoped live observation is unavailable; no lifecycle mutation is authorized.')
    tasks = {t.get('id'): t for t in snapshot.get('tasks', []) if isinstance(t, dict)} if isinstance(snapshot, dict) else {}
    workers = {w.get('dispatchId'): w for w in snapshot.get('workers', []) if isinstance(w, dict)} if isinstance(snapshot, dict) else {}
    trace_unknown = set(snapshot.get('traceUnknownOperations', [])) - set(state.get('resolvedOperations', [])) if isinstance(snapshot, dict) else set()
    verified_acceptance = {
        p['id'] for p in state['phases']
        if p['acceptance'] == 'accepted'
        and p['evidence'] and all(exists(path) for path in p['evidence'])
        and p['checks'] and all(c['status'] == 'passed' and exists(c['evidence']) for c in p['checks'])
    }
    for phase in state['phases']:
        key, acceptance = phase['id'], phase['acceptance']
        task = tasks.get(phase['taskId'])
        unmet = [dep for dep in phase['deps'] if dep not in verified_acceptance]
        if unmet:
            add('acceptance_gate_unmet', 'Predecessor phases are not accepted: ' + ', '.join(unmet), key)
        elif acceptance in ('pending', 'rejected') and observed and not state['unknownOperations'] and not trace_unknown and task and task.get('status') == 'ready':
            ready.append(key)
        if acceptance == 'blocked':
            add('blocked_phase', 'Blocked is not completed.', key)
        elif acceptance != 'accepted':
            add('unaccepted_phase', 'Phase acceptance is outstanding.', key)
        else:
            if not phase['evidence'] or any(not exists(p) for p in phase['evidence']):
                add('missing_evidence', 'Accepted phase has missing evidence artifacts.', key)
            if not phase['checks'] or any(c['status'] != 'passed' for c in phase['checks']):
                add('failed_check', 'Accepted phase lacks passing checks; skipped is not passed.', key)
            for check in phase['checks']:
                if not exists(check['evidence']):
                    add('missing_evidence', 'Check evidence artifact is unavailable.', key)
        if task is None or task.get('status') not in ('pending', 'ready', 'dispatched', 'completed', 'failed', 'blocked'):
            add('observation_unavailable', 'Expected Task is missing or its status is unknown.', key)
        elif task['status'] not in ('completed', 'failed'):
            add('unsettled_task', 'Task is not settled.', key)
        elif acceptance == 'accepted' and task['status'] != 'completed':
            add('unsettled_task', 'Accepted phase Task did not succeed.', key)
        dispatch = phase.get('dispatchId')
        if dispatch:
            worker = workers.get(dispatch)
            if worker is None or worker.get('taskId') != phase['taskId']:
                add('stale_dispatch', 'Expected Task/Dispatch identity cannot be reconciled.', key)
            else:
                if worker.get('liveness') not in ('live', 'exited'):
                    add('unverifiable_worker', 'Worker liveness is unverifiable; inspect or wait, never infer exit.', key)
                disposition = phase.get('cleanup')
                if disposition not in ('released', 'retained', 'reused') or not exists(phase.get('cleanupEvidence')):
                    add('cleanup_pending', 'Worker lacks a proved cleanup disposition.', key)
                elif worker.get('terminalState') != {'released': 'released', 'retained': 'retained', 'reused': 'active'}[disposition]:
                    add('cleanup_pending', 'Cleanup record disagrees with live terminal accounting.', key)
                if disposition == 'retained' and phase.get('retentionAuthorized') is not True:
                    add('unauthorized_retention', 'Retention needs explicit user authority.', key)
        elif acceptance == 'accepted':
            add('stale_dispatch', 'Accepted phase has no recorded Dispatch identity.', key)
    for name, code in [('pendingDeliveries', 'pending_delivery'), ('openQuestions', 'open_question'), ('unknownOperations', 'unknown_operation')]:
        if state[name]:
            add(code, f'{name} remains unresolved.')
    if trace_unknown:
        add('unknown_operation', 'Reconcile traced mutation opIds before proceeding: ' + ', '.join(sorted(trace_unknown)))
    combined = state['combinedValidation']
    if combined['required'] and (combined['status'] != 'passed' or not exists(combined.get('evidence'))):
        add('combined_validation', 'Required integrated validation lacks passing evidence.')
    expected = {p.get('dispatchId') for p in state['phases']}
    for worker in workers.values():
        if worker.get('dispatchId') not in expected and worker.get('terminalState') != 'released':
            add('cleanup_pending', 'An additional run Dispatch lacks recorded ownership and cleanup authority.')
    eligible = not findings
    if state.get('declaredOutcome') == 'completed' and not eligible:
        add('premature_completion', 'Declared completion contradicts workflow evidence.', severity='error')
    accepted = sum(p['acceptance'] == 'accepted' for p in state['phases'])
    outcome = 'completed' if eligible else ('partially-completed' if accepted else ('blocked' if any(p['acceptance'] == 'blocked' for p in state['phases']) else 'active'))
    return {'runId': state['runId'], 'completionEligible': eligible, 'outcome': outcome, 'readyPhases': ready, 'findings': findings}


# Values not explicitly safe below never enter persistent traces. Raw stdout/stderr
# go only to the invoking operator, not to diagnostic files.
SAFE_VALUES = {'--run', '--id', '--task', '--dispatch', '--retry-request', '--request', '--cursor', '--limit', '--timeout-ms', '--status', '--outcome', '--agent', '--effort', '--types', '--terminal-state'}
BOOLEAN_FLAGS = {'--json', '--wait', '--include-remote', '--ready', '--brief', '--full'}
IDENTITY_KEYS = {'id', 'runId', 'taskId', 'dispatchId', 'requestId', 'runtimeId', 'status', 'state', 'outcome', 'code', 'failedStage'}


def sanitized_argv(args):
    result, i = [], 0
    # Log command names only, never arbitrary positional payloads.
    prefix = 2 if args and args[0] in ('orchestration', 'skills') else 1
    for arg in args[:prefix]:
        result.append(arg if arg.replace('-', '').isalpha() else '[redacted]')
    i = prefix
    while i < len(args):
        flag, sep, value = args[i].partition('=')
        if not flag.startswith('--'):
            result.append('[redacted]')
            i += 1
            continue
        result.append(flag)
        if flag in BOOLEAN_FLAGS:
            i += 1
        elif sep:
            result.append(value if flag in SAFE_VALUES else '[redacted]')
            i += 1
        elif i + 1 < len(args) and not args[i + 1].startswith('--'):
            result.append(args[i + 1] if flag in SAFE_VALUES else '[redacted]')
            i += 2
        else:
            i += 1
    return result


def receipt_metadata(data):
    if not isinstance(data, dict):
        return {}
    out = {}
    for key, value in data.items():
        if key == 'ok' and type(value) is bool:
            out[key] = value
        elif key in IDENTITY_KEYS and isinstance(value, (str, int, bool)):
            out[key] = value
        elif key in ('result', 'error', '_meta', 'data', 'request', 'run', 'task', 'dispatch', 'recovery') and isinstance(value, dict):
            out[key] = receipt_metadata(value)
    return out


READ_COMMANDS = {'run-show', 'run-list', 'run-current', 'task-list', 'worker-list', 'worker-show', 'worker-read', 'dispatch-show', 'request-show', 'gate-list', 'inbox'}


def unknown_trace_operations(root):
    path = Path(root) / 'trace.jsonl'
    if not path.exists():
        return []
    starts, finishes = {}, {}
    with path.open() as stream:
        for line in stream:
            record = json.loads(line)
            if record.get('event') == 'command_started':
                starts[record['opId']] = record
            elif record.get('event') == 'command_finished':
                finishes[record['opId']] = record
    unknown = []
    for op_id, record in starts.items():
        argv = record.get('argv', [])
        if len(argv) < 2 or argv[0] != 'orchestration' or argv[1] in READ_COMMANDS:
            continue
        finish = finishes.get(op_id)
        if not finish or finish.get('timedOut') or finish.get('returncode') != 0 or finish.get('receipt', {}).get('ok') is not True:
            unknown.append(op_id)
    return unknown


def append_record(path, record):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    flags = os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, 'a') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        stream.write(json.dumps(record, ensure_ascii=False) + '\n')
        stream.flush()
        os.fsync(stream.fileno())


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds')


def execute(executable, args, root, timeout):
    op = str(uuid.uuid4())
    path = Path(root) / 'trace.jsonl'
    append_record(path, {'schemaVersion': 1, 'ts': stamp(), 'opId': op, 'event': 'command_started', 'executable': str(Path(executable).resolve()), 'cwd': str(Path.cwd()), 'argv': sanitized_argv(args)})
    started = time.monotonic()
    code, timed_out, stdout, stderr = 127, False, '', ''
    try:
        proc = subprocess.run([executable, *args], capture_output=True, text=True, timeout=timeout)
        code, stdout, stderr = proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired as exc:
        code, timed_out = 124, True
        stdout = exc.stdout or ''
        stderr = exc.stderr or ''
        stdout = stdout.decode(errors='replace') if isinstance(stdout, bytes) else stdout
        stderr = stderr.decode(errors='replace') if isinstance(stderr, bytes) else stderr
    except OSError as exc:
        stderr = str(exc)
    try:
        receipt = json.loads(stdout)
    except (ValueError, TypeError):
        receipt = None
    append_record(path, {'schemaVersion': 1, 'ts': stamp(), 'opId': op, 'event': 'command_finished', 'durationMs': round((time.monotonic() - started) * 1000), 'returncode': code, 'timedOut': timed_out, 'receipt': receipt_metadata(receipt)})
    return code, stdout, stderr, receipt


def first_id(row, camel, snake, nested):
    value = row.get(camel) or row.get(snake)
    if not value and isinstance(row.get(nested), dict):
        value = row[nested].get('id')
    return value if isinstance(value, str) else None


def collect(executable, run_id, root, timeout):
    snapshot = {'runId': run_id, 'observed': True, 'tasks': [], 'workers': [], 'errors': []}
    def get(args):
        code, _, _, receipt = execute(executable, args + ['--json'], root, timeout)
        if code != 0 or not isinstance(receipt, dict) or receipt.get('ok') is not True or not isinstance(receipt.get('result'), dict):
            snapshot['errors'].append('receipt_unavailable')
            return None
        return receipt['result']
    run = get(['orchestration', 'run-show', '--id', run_id])
    if run is None or not isinstance(run.get('run'), dict) or run['run'].get('id') != run_id:
        snapshot['errors'].append('run_scope_unknown')
    elif run['run'].get('legacy'):
        snapshot['errors'].append('legacy_inspect_only')
    tasks = get(['orchestration', 'task-list', '--run', run_id])
    if tasks is None or tasks.get('runId') != run_id or not isinstance(tasks.get('tasks'), list):
        snapshot['errors'].append('task_scope_unknown')
    else:
        for task in tasks['tasks']:
            if not isinstance(task, dict):
                snapshot['errors'].append('unknown_task_shape')
                continue
            snapshot['tasks'].append({'id': task.get('id'), 'status': task.get('status')})
    cursor, seen = None, set()
    while True:
        args = ['orchestration', 'worker-list', '--run', run_id, '--include-remote']
        if cursor:
            args += ['--cursor', cursor]
        fleet = get(args)
        if fleet is None or not isinstance(fleet.get('scope'), dict) or fleet['scope'].get('run') != run_id or not isinstance(fleet.get('workers'), list):
            snapshot['errors'].append('worker_scope_unknown')
            break
        for row in fleet['workers']:
            if not isinstance(row, dict):
                snapshot['errors'].append('unknown_worker_shape')
                continue
            projection = row.get('projection') if isinstance(row.get('projection'), dict) else {}
            live = projection.get('liveness')
            if isinstance(live, dict):
                live = live.get('verdict') or live.get('status')
            snapshot['workers'].append({'dispatchId': first_id(row, 'dispatchId', 'dispatch_id', 'dispatch'), 'taskId': first_id(row, 'taskId', 'task_id', 'task'), 'terminalState': row.get('terminalState') or row.get('terminal_state'), 'liveness': live if live in ('live', 'exited', 'unverifiable') else 'unverifiable'})
        page = fleet.get('page')
        if not isinstance(page, dict) or type(page.get('hasMore')) is not bool:
            snapshot['errors'].append('pagination_unknown')
            break
        if not page['hasMore']:
            break
        cursor = page.get('nextCursor')
        if not isinstance(cursor, str) or not cursor or cursor in seen:
            snapshot['errors'].append('pagination_incomplete')
            break
        seen.add(cursor)
    snapshot['observed'] = not snapshot['errors']
    snapshot['ts'] = stamp()
    snapshot['traceUnknownOperations'] = unknown_trace_operations(root)
    append_record(Path(root) / 'snapshots.jsonl', snapshot)
    return snapshot


def positive(value):
    number = float(value)
    if not 0 < number < float('inf'):
        raise argparse.ArgumentTypeError('Must be finite and positive')
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--orca', default='orca', help='Exact Orca executable serving the guide')
    commands = parser.add_subparsers(dest='command', required=True)
    trace = commands.add_parser('trace', help='Trace one explicit Orca invocation; never retry')
    trace.add_argument('--root', required=True)
    trace.add_argument('--timeout', type=positive, default=60)
    trace.add_argument('args', nargs=argparse.REMAINDER)
    monitor = commands.add_parser('monitor', help='Bounded read-only fleet and acceptance inspection')
    monitor.add_argument('--root', required=True)
    monitor.add_argument('--state', required=True)
    monitor.add_argument('--timeout', type=positive, default=30)
    monitor.add_argument('--samples', type=int, default=1)
    monitor.add_argument('--interval', type=positive, default=5)
    replay = commands.add_parser('replay', help='Evaluate one offline normalized snapshot')
    replay.add_argument('--state', required=True)
    replay.add_argument('--snapshot', required=True)
    commands.add_parser('harness', help='Run deterministic workflow regression scenarios')
    options = parser.parse_args()
    if options.command == 'harness':
        return subprocess.call([sys.executable, '-B', '-m', 'unittest', 'discover', '-s', str(Path(__file__).parent / 'tests'), '-v'])
    if options.command == 'trace':
        args = options.args[1:] if options.args[:1] == ['--'] else options.args
        if not args or args[0] not in ('status', '--version', 'agent-context', 'skills', 'orchestration'):
            parser.error('Only Orca workflow/status/guide commands are supported')
        if args[0] not in ('--version', 'skills') and '--json' not in args:
            args.append('--json')
        executable = shutil.which(options.orca) or options.orca
        code, stdout, stderr, _ = execute(executable, args, options.root, options.timeout)
        sys.stdout.write(stdout)
        sys.stderr.write(stderr)
        return code if code >= 0 else 128 - code
    if options.command == 'monitor' and options.samples < 1:
        parser.error('--samples must be positive')
    state_path = Path(options.state).resolve()
    try:
        state = load_state(state_path)
        if options.command == 'replay':
            snapshot_path = Path(options.snapshot)
            if snapshot_path.suffix == '.jsonl':
                snapshot = None
                with snapshot_path.open() as stream:
                    for line in stream:
                        if line.strip():
                            snapshot = json.loads(line)
                if snapshot is None:
                    raise ValueError('Snapshot stream is empty')
            else:
                snapshot = json.loads(snapshot_path.read_text())
            report = evaluate(state, snapshot, state_path.parent)
        else:
            executable = shutil.which(options.orca) or options.orca
            for index in range(options.samples):
                # Re-read coordinator attestation so a bounded monitor observes updates.
                state = load_state(state_path)
                snapshot = collect(executable, state['runId'], options.root, options.timeout)
                report = evaluate(state, snapshot, state_path.parent)
                output = Path(options.root) / 'monitoring.json'
                temporary = output.with_name('monitoring.' + str(uuid.uuid4()) + '.tmp')
                fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                with os.fdopen(fd, 'w') as stream:
                    json.dump(report, stream, indent=2)
                temporary.replace(output)
                print(json.dumps(report, ensure_ascii=False), flush=True)
                if index + 1 < options.samples:
                    time.sleep(options.interval)
            if not snapshot['observed']:
                return 2
        if options.command == 'replay':
            print(json.dumps(report, ensure_ascii=False))
        return 0 if report['completionEligible'] else 1
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print(json.dumps({'error': 'invalid_input', 'message': str(exc)}), file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
