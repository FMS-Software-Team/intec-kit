"""Exercise real subprocess and files against a synthetic Orca protocol server."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'orca_workflow.py'


class TraceMonitorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.server = self.root / 'orca-fixture'
        # A process boundary fixture, not proof that live Orca uses these fields.
        self.server.write_text('''#!/usr/bin/env python3
import json, pathlib, sys, time
root=pathlib.Path(__file__).parent
args=sys.argv[1:]
with (root/'calls.jsonl').open('a') as f: f.write(json.dumps(args)+'\\n')
mode=(root/'mode').read_text()
if mode=='timeout':
    time.sleep(5)
    sys.exit(0)
if mode=='error':
    print(json.dumps({'ok':False,'error':{'code':'inject_rejected','message':'PRIVATE_PROMPT secret=PRIVATE_KEY','data':{'requestId':'req-1'}}}))
    sys.exit(7)
if args[:2]==['orchestration','run-show']:
    result={'run':{'id':'run-test'}}
elif args[:2]==['orchestration','task-list']:
    result={'runId':'run-test','tasks':[{'id':'task-1','status':'completed','spec':'PRIVATE_PROMPT'}]}
elif args[:2]==['orchestration','worker-list']:
    page_two='--cursor' in args
    result={'scope':{'run':'wrong-run' if mode=='wrong-scope' else 'run-test'},'page':{'hasMore':not page_two,'nextCursor':None if page_two else 'page-2'},'workers':[] if not page_two else [{'dispatchId':'disp-1','taskId':'task-1','terminalState':'released','projection':{'liveness':{'verdict':'exited'}},'transcript':'PRIVATE_PROMPT'}]}
else:
    sys.exit(99)
print(json.dumps({'ok':True,'result':result}))
''')
        self.server.chmod(0o700)
        (self.root / 'mode').write_text('normal')
        (self.root / 'proof.txt').write_text('Independent check and cleanup artifacts for fixture.')
        self.state = {'schemaVersion': 1, 'runId': 'run-test', 'phases': [{'id': 'p01', 'taskId': 'task-1', 'dispatchId': 'disp-1', 'deps': [], 'acceptance': 'accepted', 'evidence': ['proof.txt'], 'checks': [{'status': 'passed', 'evidence': 'proof.txt'}], 'cleanup': 'released', 'cleanupEvidence': 'proof.txt'}], 'pendingDeliveries': [], 'openQuestions': [], 'unknownOperations': [], 'combinedValidation': {'required': False, 'status': 'pending'}}
        (self.root / 'state.json').write_text(json.dumps(self.state))

    def invoke(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), '--orca', str(self.server), *args], capture_output=True, text=True, timeout=10)

    def records(self, name):
        return [json.loads(line) for line in (self.root / name).read_text().splitlines()]

    def test_failed_mutation_is_traced_once_without_prompt_or_credentials(self):
        (self.root / 'mode').write_text('error')
        result = self.invoke('trace', '--root', str(self.root), '--', 'orchestration', 'worker-start', '--spec', 'PRIVATE_PROMPT', '--pairing-code=PRIVATE_KEY')
        self.assertEqual(result.returncode, 7)
        records = self.records('trace.jsonl')
        self.assertEqual([r['event'] for r in records], ['command_started', 'command_finished'])
        self.assertEqual(records[0]['opId'], records[1]['opId'])
        self.assertEqual(records[1]['receipt']['error']['code'], 'inject_rejected')
        self.assertNotIn('PRIVATE_PROMPT', (self.root / 'trace.jsonl').read_text())
        self.assertNotIn('PRIVATE_KEY', (self.root / 'trace.jsonl').read_text())
        self.assertEqual(len(self.records('calls.jsonl')), 1, 'Failed mutation must never auto-retry')
        self.assertEqual(records[1]['receipt']['error']['data']['requestId'], 'req-1')
        (self.root / 'mode').write_text('normal')
        monitor = self.invoke('monitor', '--root', str(self.root), '--state', str(self.root / 'state.json'))
        self.assertEqual(monitor.returncode, 1)
        self.assertIn('unknown_operation', {f['code'] for f in json.loads(monitor.stdout)['findings']})
        # Reconciliation is explicit; the tracer opId is not Orca's requestId.
        self.state['resolvedOperations'] = [records[0]['opId']]
        (self.root / 'state.json').write_text(json.dumps(self.state))
        reconciled = self.invoke('monitor', '--root', str(self.root), '--state', str(self.root / 'state.json'))
        self.assertEqual(reconciled.returncode, 0, reconciled.stderr)

    def test_transport_timeout_records_unknown_receipt_without_retry(self):
        (self.root / 'mode').write_text('timeout')
        result = self.invoke('trace', '--root', str(self.root), '--timeout', '0.2', '--', 'orchestration', 'worker-start', '--spec', 'unfinished')
        self.assertEqual(result.returncode, 124)
        finished = self.records('trace.jsonl')[-1]
        self.assertTrue(finished['timedOut'])
        self.assertEqual(finished['receipt'], {})
        self.assertEqual(len(self.records('calls.jsonl')), 1)

    def test_monitor_follows_remote_fleet_pages_and_redacts_payloads(self):
        result = self.invoke('monitor', '--root', str(self.root), '--state', str(self.root / 'state.json'))
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        report = json.loads(result.stdout)
        self.assertTrue(report['completionEligible'])
        self.assertEqual(report['outcome'], 'completed')
        self.assertNotIn('PRIVATE_PROMPT', (self.root / 'snapshots.jsonl').read_text())
        # Page two owns the expected Dispatch; missing it would produce stale_dispatch.
        snapshot = self.records('snapshots.jsonl')[-1]
        self.assertEqual(snapshot['workers'][0]['dispatchId'], 'disp-1')
        replay = self.invoke('replay', '--state', str(self.root / 'state.json'), '--snapshot', str(self.root / 'snapshots.jsonl'))
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(json.loads(replay.stdout)['outcome'], 'completed')

    def test_wrong_run_scope_never_grants_completion(self):
        (self.root / 'mode').write_text('wrong-scope')
        result = self.invoke('monitor', '--root', str(self.root), '--state', str(self.root / 'state.json'))
        self.assertEqual(result.returncode, 2)
        self.assertFalse(json.loads(result.stdout)['completionEligible'])
        self.assertIn('worker_scope_unknown', self.records('snapshots.jsonl')[-1]['errors'])


if __name__ == '__main__':
    unittest.main()
