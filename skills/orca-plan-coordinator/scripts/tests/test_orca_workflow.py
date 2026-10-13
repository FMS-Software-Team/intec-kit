"""Synthetic lifecycle scenarios; evidence files are real, no live Orca calls."""
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('orca_workflow', Path(__file__).resolve().parents[1] / 'orca_workflow.py')
workflow = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(workflow)


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for name in ('review.md', 'checks.log', 'cleanup.json'):
            (self.root / name).write_text('Scenario evidence, not live verification.')
        self.phase = {'id': 'p01', 'taskId': 'task-1', 'dispatchId': 'disp-1', 'deps': [], 'acceptance': 'accepted', 'evidence': ['review.md'], 'checks': [{'status': 'passed', 'evidence': 'checks.log'}], 'cleanup': 'released', 'cleanupEvidence': 'cleanup.json'}
        self.state = {'schemaVersion': 1, 'runId': 'run-1', 'phases': [self.phase], 'pendingDeliveries': [], 'openQuestions': [], 'unknownOperations': [], 'combinedValidation': {'required': False, 'status': 'pending'}}
        self.snapshot = {'runId': 'run-1', 'observed': True, 'errors': [], 'tasks': [{'id': 'task-1', 'status': 'completed'}], 'workers': [{'dispatchId': 'disp-1', 'taskId': 'task-1', 'terminalState': 'released', 'liveness': 'exited'}]}

    def result(self):
        return workflow.evaluate(self.state, self.snapshot, self.root)

    def assert_blocked(self, code):
        result = self.result()
        self.assertFalse(result['completionEligible'])
        self.assertIn(code, {f['code'] for f in result['findings']})
        return result

    def test_verified_phase_and_cleanup_complete(self):
        self.state['declaredOutcome'] = 'completed'
        self.assertEqual(self.result()['outcome'], 'completed')
        self.assertTrue(self.result()['completionEligible'])

    def test_blocked_phase_is_partial_not_complete(self):
        self.state['phases'].append({'id': 'p02', 'taskId': 'task-2', 'deps': [], 'acceptance': 'blocked', 'evidence': [], 'checks': []})
        self.snapshot['tasks'].append({'id': 'task-2', 'status': 'blocked'})
        self.state['declaredOutcome'] = 'completed'
        result = self.assert_blocked('blocked_phase')
        self.assertEqual(result['outcome'], 'partially-completed')
        self.assertIn('premature_completion', {f['code'] for f in result['findings']})
        self.state['declaredOutcome'] = 'partially-completed'
        self.assertNotIn('premature_completion', {f['code'] for f in self.result()['findings']})

    def test_dependent_waits_for_accepted_repair_and_existing_evidence(self):
        dependent = {'id': 'p02', 'taskId': 'task-2', 'deps': ['p01'], 'acceptance': 'pending', 'evidence': [], 'checks': []}
        self.state['phases'].append(dependent)
        self.snapshot['tasks'].append({'id': 'task-2', 'status': 'ready'})
        self.phase['acceptance'] = 'rejected'
        self.assertNotIn('p02', self.assert_blocked('acceptance_gate_unmet')['readyPhases'])
        self.phase['acceptance'] = 'accepted'
        self.phase['evidence'] = ['absent-review.md']
        self.assertNotIn('p02', self.assert_blocked('missing_evidence')['readyPhases'])
        self.phase['evidence'] = ['review.md']
        self.assertIn('p02', self.result()['readyPhases'])

    def test_checks_and_evidence_are_required_for_acceptance(self):
        original = copy.deepcopy(self.phase)
        for checks in ([], [{'status': 'failed', 'evidence': 'checks.log'}], [{'status': 'skipped', 'evidence': 'checks.log'}]):
            with self.subTest(checks=checks):
                self.phase['checks'] = checks
                self.assert_blocked('failed_check')
        self.phase.update(copy.deepcopy(original))
        self.phase['checks'][0]['evidence'] = 'missing.log'
        self.assert_blocked('missing_evidence')
        self.phase.update(copy.deepcopy(original))
        self.phase['evidence'] = [str(self.root / 'review.md')]
        self.assertTrue(self.result()['completionEligible'])

    def test_stale_or_missing_dispatch_does_not_settle_current_attempt(self):
        for workers in ([], [{'dispatchId': 'old-attempt', 'taskId': 'task-1', 'terminalState': 'released', 'liveness': 'exited'}]):
            with self.subTest(workers=workers):
                self.snapshot['workers'] = workers
                self.assert_blocked('stale_dispatch')

    def test_unknown_observation_is_not_exit(self):
        self.snapshot['workers'][0]['liveness'] = 'unverifiable'
        self.assert_blocked('unverifiable_worker')
        self.snapshot['observed'] = False
        self.assert_blocked('observation_unavailable')
        self.snapshot['observed'] = True
        self.snapshot['tasks'] = []
        self.assert_blocked('observation_unavailable')

    def test_unsettled_or_failed_task_cannot_back_accepted_phase(self):
        for status in ('pending', 'ready', 'dispatched', 'failed'):
            with self.subTest(status=status):
                self.snapshot['tasks'][0]['status'] = status
                self.assert_blocked('unsettled_task')

    def test_cleanup_requires_live_accounting_and_retention_authority(self):
        self.phase.pop('cleanup')
        self.assert_blocked('cleanup_pending')
        self.phase['cleanup'] = 'released'
        self.snapshot['workers'][0]['terminalState'] = 'reclaimable'
        self.assert_blocked('cleanup_pending')
        self.phase['cleanup'] = 'retained'
        self.snapshot['workers'][0].update(terminalState='retained', liveness='live')
        self.assert_blocked('unauthorized_retention')
        self.phase['retentionAuthorized'] = True
        self.assertTrue(self.result()['completionEligible'], 'Live settled interactive terminal may be explicitly retained')
        self.phase.pop('cleanupEvidence')
        self.assert_blocked('cleanup_pending')

    def test_unresolved_channels_and_traced_mutation_block_completion(self):
        for key, code in [('pendingDeliveries', 'pending_delivery'), ('openQuestions', 'open_question'), ('unknownOperations', 'unknown_operation')]:
            with self.subTest(channel=key):
                self.state[key] = ['unresolved-1']
                self.assert_blocked(code)
                self.state[key] = []
        self.snapshot['traceUnknownOperations'] = ['local-op-1']
        self.assert_blocked('unknown_operation')
        self.state['resolvedOperations'] = ['local-op-1']
        self.assertTrue(self.result()['completionEligible'])

    def test_required_integrated_validation_needs_passing_artifact(self):
        for status, evidence in [('pending', 'checks.log'), ('failed', 'checks.log'), ('passed', 'missing.log')]:
            with self.subTest(status=status, evidence=evidence):
                self.state['combinedValidation'] = {'required': True, 'status': status, 'evidence': evidence}
                self.assert_blocked('combined_validation')
        self.state['combinedValidation'] = {'required': True, 'status': 'passed', 'evidence': 'checks.log'}
        self.assertTrue(self.result()['completionEligible'])

    def test_invalid_state_rejected_before_runtime_access(self):
        path = self.root / 'state.json'
        cases = []
        for version in (None, 2, '1', True):
            bad = copy.deepcopy(self.state)
            bad['schemaVersion'] = version
            cases.append(bad)
        for key in ('runId', 'phases'):
            bad = copy.deepcopy(self.state)
            del bad[key]
            cases.append(bad)
        bad = copy.deepcopy(self.state)
        bad['phases'].append(copy.deepcopy(bad['phases'][0]))
        cases.append(bad)
        for dep in ('ghost', 'p01'):
            bad = copy.deepcopy(self.state)
            bad['phases'][0]['deps'] = [dep]
            cases.append(bad)
        for bad in cases:
            with self.subTest(state=bad):
                path.write_text(json.dumps(bad))
                with self.assertRaises(ValueError):
                    workflow.load_state(path)


if __name__ == '__main__':
    unittest.main()
