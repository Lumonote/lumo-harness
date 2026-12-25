"""Offline contracts. The database, network and installer are never executed."""
from contextlib import redirect_stdout
from datetime import datetime, timezone
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'project-acceptance.py'
SPEC = importlib.util.spec_from_file_location('project_acceptance', SCRIPT)
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

ENV = {key: 'private-' + key for key in gate.REQUIRED['handoff'][0]}
ENV['LUMO_CHECK_PROGRESS_URL'] = 'https://example.invalid/lumo/api/workforce/progress'
QUEUE = dict(pending=4, deferred=0, claimed=2, expired=0, invalid=0, oldest_seconds=5)
ANOMALY = dict(task_ref='a' * 24, run_ref='b' * 24, attempt=1, deliveries=2, reason='node_lost',
               resumed_attempt=2, resume_ms=900)
OBSERVED = dict(read_only=True, active=True, recoveries=1, resume_p95_ms=900, focus_run='private-run',
                focus_attempt=2, focus_manifest='c' * 64, focus_ms=900, devices=2, engines=2, anomalies=[ANOMALY])
HANDOFF = ['--execute', '--only', 'handoff', '--max-resume-ms', '900']
OPERATIONS = ['--execute', '--only', 'operations', '--max-pending', '5', '--replicas', '1']


def page(user, **updates):
    item = dict(task=ENV['LUMO_CHECK_TASK_ID'], run='private-run', attempt=2, state='COMPLETED',
                receipt='COMPLETED', manifest=OBSERVED['focus_manifest'])
    return dict(realm=ENV['LUMO_CHECK_REALM'], user=user, project=ENV['LUMO_CHECK_PROJECT_ID'],
                id=ENV['LUMO_CHECK_PLAN_ID'], revision=3, items=[{**item, **updates}]), 1


class Acceptance(unittest.TestCase):
    def invoke(self, args, env=ENV):
        out = io.StringIO()
        with redirect_stdout(out), patch.dict(os.environ, env, clear=True):
            code = gate.main(args)
        for text in ('private-', 'example.invalid', 'focus_run', OBSERVED['focus_manifest']):
            self.assertNotIn(text, out.getvalue())
        return code, json.loads(out.getvalue())['checks']

    def test_plan_and_incomplete_inputs_are_inert(self):
        with patch.object(gate.check, 'query_database') as query, patch.object(gate.check, 'fetch') as fetch:
            self.assertEqual(set(self.invoke([])[1]), set(gate.REQUIRED))
            code, checks = self.invoke(['--execute'], {})
            self.assertEqual(code, 2)
            for result in checks.values():
                self.assertEqual(result['status'], 'not_verified')
            query.assert_not_called()
            fetch.assert_not_called()

    def test_queue_history_includes_midpoint_violations_and_no_raw_diagnostics(self):
        with patch.object(gate.time, 'sleep') as sleep, patch.object(gate.check, 'snapshot', side_effect=[
                QUEUE, dict(QUEUE, pending=6), dict(QUEUE, pending=2)]), patch.object(
                    gate.check, 'query_database', return_value=OBSERVED) as query:
            code, checks = self.invoke(OPERATIONS)
            self.assertEqual((code, sleep.call_count), (1, 2))
            row = checks['operations']
            self.assertEqual(row['violations'], ['1_pending'])
            self.assertEqual(row['delta']['pending'], -2)
            self.assertEqual(row['anomalies'], [ANOMALY])
            self.assertEqual(row['resume_p95_ms'], 900)
            self.assertIn('READ ONLY;', query.call_args.args[0])
            self.assertIn('ROLLBACK;', query.call_args.args[0])

    def test_reject_extra_anomaly_fields_and_invalid_observation_windows(self):
        bad = dict(OBSERVED, anomalies=[dict(ANOMALY, raw='private-message')])
        with patch.object(gate.time, 'sleep'), patch.object(gate.check, 'snapshot', return_value=QUEUE) as snap, patch.object(
                gate.check, 'query_database', return_value=bad):
            self.assertEqual(self.invoke(OPERATIONS + ['--hours', '169'])[0], 1)
            snap.assert_not_called()
            self.assertEqual(self.invoke(OPERATIONS)[1]['operations']['error'], 'invalid_anomaly')

    def test_handoff_requires_two_accounts_same_current_manifest_and_budget(self):
        with patch.object(gate.check, 'fetch', side_effect=[page('private-a'), page('private-b')]) as get, patch.object(
                gate.check, 'query_database', return_value=OBSERVED):
            code, checks = self.invoke(HANDOFF)
            self.assertEqual((code, checks['handoff']['resume_ms']), (0, 900))
            self.assertEqual(get.call_args.args[0].path, '/lumo/api/projects/' + ENV['LUMO_CHECK_PROJECT_ID'] + '/plans')
            self.assertEqual(get.call_args.args[1], dict(id=ENV['LUMO_CHECK_PLAN_ID'], delivery=1))
            self.assertEqual(get.call_args.kwargs['token'], ENV['LUMO_CHECK_PEER_TOKEN'])
        with patch.object(gate.check, 'fetch') as get:
            self.assertEqual(self.invoke(HANDOFF, dict(ENV, LUMO_CHECK_PEER_TOKEN=ENV['LUMO_CHECK_TOKEN']))[0], 1)
            get.assert_not_called()
        for peer, db in [(page('private-a'), OBSERVED), (page('private-b', manifest='d' * 64), OBSERVED),
                         (page('private-b', receipt='FAILED'), OBSERVED),
                         (page('private-b'), dict(OBSERVED, focus_run='private-old')),
                         (page('private-b'), dict(OBSERVED, focus_ms=901))]:
            with patch.object(gate.check, 'fetch', side_effect=[page('private-a'), peer]), patch.object(
                    gate.check, 'query_database', return_value=db):
                self.assertEqual(self.invoke(HANDOFF)[0], 1)

    def test_devices_engines_are_independent_and_errors_are_redacted(self):
        args = ['--execute', '--only', 'devices', '--only', 'engines']
        with patch.object(gate.check, 'query_database', return_value=dict(OBSERVED, engines=1)):
            code, checks = self.invoke(args)
            self.assertEqual((code, checks['devices']['status'], checks['engines']['status']), (1, 'passed', 'failed'))
        with patch.object(gate.check, 'query_database', side_effect=ValueError('private-secret')):
            self.assertEqual(self.invoke(args)[0], 1)

    def bundle(self):
        temp = tempfile.TemporaryDirectory(prefix='private-')
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        identity = dict(environment_id='private-acceptance', cluster_uid='private-cluster', namespace='private-lumo',
                        release='private-helm', platform_commit='a' * 40, upstream_commit='b' * 40)
        policy = dict(identity, schema_version='lumo-production-evidence-policy/v1', max_age_days=1,
                      max_rpo_ms=1000, max_rto_ms=3000, require_idp=False, require_kms=False)
        (root / 'policy.json').write_text(json.dumps(policy))
        return root, identity, dict(LUMO_CHECK_POLICY=str(root / 'policy.json'), LUMO_CHECK_ARTIFACT_DIR=str(root),
                                    LUMO_CHECK_OBSERVATIONS=str(root / 'results.json'), LUMO_CHECK_EVIDENCE_ROOT=str(root))

    def test_recovery_checks_hashes_and_recovery_objectives(self):
        root, identity, env = self.bundle()
        stamp = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')
        observations = dict(identity, schema_version='lumo-production-observations/v1', checks=[], hosts=[
            dict(host_id=n, failure_domain='private-domain-' + n, volume_id='private-disk-' + n) for n in 'ab'])
        for name, expected in gate.evidence.SCENARIOS.items():
            source = root / ('private-' + name)
            source.write_text('private-test-only')
            observed = dict(expected)
            if name == 'pitr_restore':
                observed.update(rpo_ms=50, rto_ms=1200)
            observations['checks'].append(dict(scenario=name, started_at=stamp, finished_at=stamp, status='passed',
                host_ids=['a', 'b'], observed=observed, evidence=[dict(path=source.name,
                sha256=hashlib.sha256(source.read_bytes()).hexdigest())]))
        (root / 'results.json').write_text(json.dumps(observations))
        args = ['--execute', '--only', 'recovery']
        code, checks = self.invoke(args, env)
        self.assertEqual((code, checks['recovery']['rto_ms']), (0, 1200))
        (root / 'private-pitr_restore').write_text('private-changed')
        self.assertEqual(self.invoke(args, env)[0], 1)

    def test_installer_budgets_require_all_desktop_targets_and_exclude_server_archives(self):
        desktop = {'darwin-arm64', 'darwin-x64', 'win-x64'}
        budgets = {name: {'total': dict(contentBytes=200, fileCount=10)}
                   for name in desktop | {'linux-x64', 'linux-arm64'}}
        with patch.object(gate.evidence, 'load', return_value={'targets': budgets}):
            self.assertEqual(set(gate.installer_budgets()), desktop)
            del budgets['win-x64']
            with self.assertRaisesRegex(gate.check.Failure, 'missing_installer_budget'):
                gate.installer_budgets()

    def test_release_verifies_three_targets_identity_signing_and_bytes(self):
        root, identity, env = self.bundle()
        args = ['--execute', '--only', 'release']
        self.assertEqual(self.invoke(args, env)[0], 1)
        version = json.loads((gate.HERE.parent / 'package.json').read_text())['version']
        for target in ('darwin-x64', 'darwin-arm64', 'win-x64'):
            mac = target.startswith('darwin')
            artifact = root / ('private-' + target + ('.dmg' if mac else '.exe'))
            artifact.write_text(target)
            receipt = dict(schemaVersion=1, artifact=artifact.name, bytes=artifact.stat().st_size,
                           sha256=hashlib.sha256(artifact.read_bytes()).hexdigest(), version=version, target=target,
                           runtime=dict(contentBytes=200, fileCount=10), sourceRevision=identity['platform_commit'],
                           upstreamRevision=identity['upstream_commit'], signing=dict(status='signed', certificate=True),
                           receipt=dict(status='signed', thumbprint='d' * 40))
            if mac:
                receipt['receipt'] = receipt['notarization'] = dict(status='Accepted', id='12345678-1234-1234-1234-123456789abc')
            path = root / (artifact.name + '.release.json')
            path.write_text(json.dumps(receipt))
        code, checks = self.invoke(args, env)
        self.assertEqual(code, 0, checks)
        self.assertEqual(set(checks['release']['targets']), {'darwin-arm64', 'darwin-x64', 'win-x64'})
        extra = root / 'private-server.exe.release.json'
        extra.write_text(json.dumps({**receipt, 'target': 'linux-x64'}))
        self.assertEqual(self.invoke(args, env)[1]['release']['error'], 'missing_or_extra_installers')
        extra.unlink()
        for change in [dict(sourceRevision='c' * 40), dict(signing=dict(status='unsigned', certificate=False)),
                       dict(target='linux-x64'), dict(runtime=dict(contentBytes=2**40, fileCount=1)),
                       dict(version='invalid'), dict(artifact='../private.exe'), dict(sha256='f' * 64)]:
            path.write_text(json.dumps({**receipt, **change}))
            self.assertEqual(self.invoke(args, env)[0], 1)
        path.write_text(json.dumps(receipt))
        artifact.rename(root / 'private-elsewhere')
        artifact.symlink_to(root / 'private-elsewhere')
        self.assertEqual(self.invoke(args, env)[0], 1)


if __name__ == '__main__':
    unittest.main()
