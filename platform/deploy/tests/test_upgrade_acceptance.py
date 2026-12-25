"""Synthetic contracts in temporary directories only. No product evidence is generated."""
from contextlib import redirect_stdout
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'upgrade-acceptance.py'
SPEC = importlib.util.spec_from_file_location('upgrade_acceptance', SCRIPT)
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def timestamp(t):
    return t.isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def project_output(policy):
    # Use the original CLI and matrix with isolated data sources. No duplicated
    # copy of project-acceptance.py's envelope or CLI defaults in the tests.
    source = gate.project
    env = {key: 'private-' + key for keys, _ in source.REQUIRED.values() for key in keys}
    env['LUMO_CHECK_PROGRESS_URL'] = 'https://example.invalid/v1/workforce/progress'
    queue = dict(migrations_checked=len(list((SCRIPT.parent / 'migrations').glob('*.sql'))),
                 pending=2, claimed=1, expired=0, invalid=0, deferred=0, oldest_seconds=1)
    db = dict(devices=2, engines=2, anomalies=[], recoveries=1, resume_p95_ms=200)
    recovery = dict(status='passed', evidence_status='operator-observations-not-independently-attested',
                    policy_digest=policy, observations_digest='a' * 64, files_checked=10, violations=[],
                    rpo_ms=400, rto_ms=500)
    release = dict(status='passed', evidence_status='installer-files-and-receipts-only', policy_digest=policy,
                   targets={name: dict(bytes=3, sha256=digest(name.encode()))
                            for name in ['darwin-arm64', 'darwin-x64', 'win-x64']})
    handoff = dict(status='passed', accounts=2, attempt=2, resume_ms=200, max_resume_ms=500)

    def measure(opts, _, project, size):
        return dict(pairs=opts.samples, visible_min=size, visible_max=size, first_p50_ms=10, first_p95_ms=13,
                    first_p99_ms=16, next_p50_ms=12, next_p95_ms=15, next_p99_ms=19, elapsed_ms=200,
                    requests_per_second=200.0)

    output = io.StringIO()
    with patch.dict(os.environ, env, clear=True), redirect_stdout(output), \
            patch.object(source.check, 'snapshot', return_value=queue), patch.object(source.check, 'measure', measure), \
            patch.object(source, 'observe', return_value=db), patch.object(source, 'handoff', return_value=handoff), \
            patch.object(source, 'release', return_value=release), patch.object(source, 'recovery', return_value=recovery), \
            patch.object(source.time, 'monotonic', side_effect=range(0, 100, 5)), patch.object(source.time, 'sleep'):
        code = source.main(['--execute', '--max-p95-ms', '20', '--max-pending', '4', '--replicas', '2',
                            '--max-resume-ms', '500'])
    if code != 0:
        raise AssertionError(output.getvalue())
    return json.loads(output.getvalue())


class UpgradeAcceptance(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='private-bundle-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        identity = dict(environment_id='private-drill', cluster_uid='private-cluster', namespace='private-namespace',
                        release='private-release', platform_commit='a' * 40, upstream_commit='b' * 40)
        self.policy = dict(identity, schema_version='lumo-production-evidence-policy/v1', max_age_days=1,
                           max_rpo_ms=1000, max_rto_ms=2000, require_idp=False, require_kms=False)
        self.policy_path = self.root / 'policy.json'
        self.policy_path.write_text(json.dumps(self.policy))
        policy_digest = gate.evidence.digest(self.policy)
        self.rows = dict(project=project_output(policy_digest))
        receipt = dict(executions=1, turn='completed', command='completed', settlements=1, cleanups=1,
                       contradictory_writes=0, requeues=0)
        observations = {
            'thread': dict(before_send=receipt.copy(), after_commit=receipt.copy(), poll_first=receipt.copy(),
                           legacy_failed=receipt.copy(), legacy_client_commit='c' * 40,
                           unresolved=dict(pending=1, reclaims=0, replays=0)),
            'reply': dict(accounts=2, devices=2, racing_replies=2, read_only_views=1, reconnects=1, lost_acks=1,
                          accepted=1, consumed=1, read_only_consumed=0, reminders_after_read=1,
                          reconnect_resends=0, lost_ack_resends=0, unconfirmed_state='unknown'),
            'quota': dict(instances=2, backlog=100, eligible=70, woken=70, inflight_blocks=1, cooldown_extensions=1,
                          peak_per_account_per_round=1, other_tenant_wakes=8, drafts_before=2, drafts_added=1,
                          drafts_after=3, early_wakes=0, inflight_wakes=0, unauthorized_wakes=0, duplicate_wakes=0,
                          outbound_replays=0, drafts_sent=0),
            'candidate': dict(repository_id='9', workflow_id='10', run_id='11', old_attempt=1, run_attempt=2,
                              old_head_sha='d' * 40, head_sha='e' * 40, tested_sha='e' * 40, old_manifest='f' * 64,
                              manifest='a' * 64, required_jobs=['build', 'api'], passed_jobs=['api', 'build'],
                              stale_evidence_retained=True, rejections=dict(content_changed=1, head_changed=1,
                              rerun=1, combination_changed=1, late_success=1, no_permission=1,
                              missing_check=1, missing_log=1), incorrect_passes=dict(content_changed=0, head_changed=0,
                              rerun=0, combination_changed=0, late_success=0, no_permission=0,
                              missing_check=0, missing_log=0)),
        }
        now = datetime.now(timezone.utc)
        start = now - timedelta(minutes=10)
        self.manifest = dict(identity, schema_version='lumo-upgrade-bundle/v1', source='isolated-deployment',
                             run_id='private-run', started_at=timestamp(start), finished_at=timestamp(now))
        # Simulated CLI time is inside the collection window, including sub-millisecond rounding.
        self.rows['project']['started_at'] = (now - timedelta(minutes=1)).isoformat()
        for name, row in observations.items():
            trace = ('private-fixture-' + name).encode()
            (self.root / (name + '.trace')).write_bytes(trace)
            self.rows[name] = dict(schema_version='lumo-upgrade-drill/v1', source='isolated-deployment',
                                   run_id='private-run', name=name, status='passed', policy_digest=policy_digest,
                                   started_at=timestamp(start), finished_at=timestamp(now), observed=row,
                                   trace_sha256=digest(trace))

    def seal(self, rows=None, **manifest):
        sums = {}
        for name, row in (self.rows if rows is None else rows).items():
            raw = json.dumps(row).encode()
            (self.root / (name + '.json')).write_bytes(raw)
            sums[name] = digest(raw)
        raw = json.dumps({**self.manifest, 'reports': sums, **manifest}).encode()
        (self.root / 'manifest.json').write_bytes(raw)
        return ['--execute', '--policy', str(self.policy_path), '--root', str(self.root), '--manifest-sha256', digest(raw)]

    def invoke(self, expected, args):
        out = io.StringIO()
        with redirect_stdout(out):
            code = gate.main(args)
        self.assertNotIn('private-', out.getvalue())
        self.assertEqual(code, expected, out.getvalue())
        value = json.loads(out.getvalue())
        if '--execute' in args:
            self.assertEqual(gate.EXIT[value['status']], expected)
        return value

    def test_inert_and_complete_paths(self):
        with patch.object(gate, 'read') as inputs:
            self.assertEqual(self.invoke(0, [])['status'], 'plan_only')
            self.invoke(2, ['--execute'])
            inputs.assert_not_called()
        with patch.object(gate.project, 'execute') as execute:
            report = self.invoke(0, self.seal())
            execute.assert_not_called()
        self.assertEqual(len(report['checks']), 11)
        self.assertEqual(set(check['status'] for check in report['checks'].values()), {'passed'})

    def extended_bundle(self):
        rows = deepcopy(self.rows)
        for name in gate.DRILLS:
            rows[name]['schema_version'] = 'lumo-upgrade-drill/v2'
        rows['thread']['extended'] = dict(distinct_hosts=2, connection_lost=True, reconciled=True,
                                          repeated_executions=0, conflicting_terminals=0)
        rows['reply']['extended'] = dict(runtime_claims=1, runtime_consumptions=1, runtime_resumes=1,
                                         stale_attempt_rejected=True, wrong_node_rejected=True, revoked_rejected=True,
                                         duplicate_resumes=0, tool_approvals=0)
        rows['quota']['extended'] = dict(process_replaced=True, waiting_intents_recovered=1, upstream_dispatches=1,
                                         concurrent_takeovers=0, expired_dispatches=0, revoked_dispatches=0,
                                         unknown_effect_replays=0, draft_dispatches=0)
        # Lexicographic order is deliberate. The query may return the anchor before repository 10.
        signature = digest(('10:' + '1' * 40 + ':' + '1' * 40 + '\n9:' + 'e' * 40 + ':' + '2' * 40 + '\n').encode())
        blocks = ['queue_replaced', 'peer_head_changed', 'peer_missing', 'job_missing']
        rows['candidate']['extended'] = dict(
            members=[
                dict(repository_id='9', head_sha='e'*40, tested_sha='2'*40, merge_group_sha='2'*40,
                     scope='github_merge_group', queue_entry_id='entry-8', ci_run_id='21',
                     ci_attempt=1, manifest='a'*64, state='passed'),
                dict(repository_id='10', head_sha='1'*40, tested_sha='1'*40, merge_group_sha=None,
                     scope='github_push_head', queue_entry_id=None, ci_run_id='22',
                     ci_attempt=1, manifest='c'*64, state='passed')],
            digest=signature, job='lumo-combination-' + signature, job_id='902', job_state='passed',
            job_origin=dict(repository_id='9', ci_run_id='21', ci_attempt=1, tested_sha='2'*40),
            rejections=dict.fromkeys(blocks, 1), incorrect_passes=dict.fromkeys(blocks, 0))
        return rows

    def test_extended_evidence_is_explicit_and_fails_closed(self):
        strict = ['--require-extended']
        self.assertEqual(self.invoke(2, self.seal() + strict)['bundle']['reason'], 'extended_evidence_required')
        rows = self.extended_bundle()
        args = self.seal(rows, schema_version='lumo-upgrade-bundle/v2')
        self.assertEqual(self.invoke(0, args + strict)['bundle_version'], 'v2')
        for name, field, value in [('thread', 'distinct_hosts', 1), ('reply', 'runtime_claims', True),
                                   ('reply', 'revoked_rejected', False), ('quota', 'unknown_effect_replays', 1),
                                   ('quota', 'process_replaced', False), ('candidate', 'job_state', 'cancelled')]:
            changed = deepcopy(rows)
            changed[name]['extended'][field] = value
            with self.subTest(field=field):
                self.invoke(1, self.seal(changed, schema_version='lumo-upgrade-bundle/v2') + strict)
        del rows['reply']['extended']
        self.invoke(2, self.seal(rows, schema_version='lumo-upgrade-bundle/v2') + strict)

    def test_combination_digest_and_active_queue_are_recomputed(self):
        for index, changes in [
            (1, dict(repository_id='9')), (0, dict(merge_group_sha='f'*40)),
            (1, dict(head_sha='3'*40, tested_sha='3'*40)), (0, dict(queue_entry_id='')),
            (0, dict(manifest='9'*64)), (1, dict(state='failed')),
        ]:
            rows = self.extended_bundle()
            rows['candidate']['extended']['members'][index].update(changes)
            with self.subTest(changes=changes):
                self.invoke(1, self.seal(rows, schema_version='lumo-upgrade-bundle/v2'))

    def test_combination_job_must_come_from_this_anchor_and_this_attempt(self):
        for field, value in [('repository_id', '10'), ('ci_run_id', '22'),
                             ('ci_attempt', 2), ('ci_attempt', True), ('tested_sha', 'e'*40)]:
            rows = self.extended_bundle()
            rows['candidate']['extended']['job_origin'][field] = value
            with self.subTest(field=field, value=value):
                self.invoke(1, self.seal(rows, schema_version='lumo-upgrade-bundle/v2'))

    def test_missing_reports_plans_partial_selections_and_skips(self):
        for name in self.rows:
            with self.subTest(missing=name):
                self.invoke(2, self.seal({k: v for k, v in self.rows.items() if k != name}))
        self.invoke(2, self.seal(dict(self.rows, project=dict(status='plan_only', execute_with='--execute', checks={}))))
        self.invoke(2, self.seal(dict(self.rows, quota=dict(status='skipped'))))
        for change in [dict(execute=False), dict(matrix=False), dict(only=['engines'])]:
            rows = deepcopy(self.rows)
            rows['project']['settings'].update(change)
            self.invoke(2, self.seal(rows))
        del self.rows['project']['checks']['handoff']
        self.invoke(2, self.seal())
        self.rows['reply']['status'] = 'failed'
        self.invoke(1, self.seal())

    def test_explicit_project_failures_dominate_missing_inputs(self):
        project = self.rows['project']
        project.update(status='not_verified')
        project['settings']['max_p95_ms'] = None
        project['checks']['performance'] = dict(status='not_verified', missing=['--max-p95-ms'])
        self.invoke(2, self.seal())
        project.update(status='failed')
        project['checks']['devices'] = dict(status='failed', error='private-failure')
        checks = self.invoke(1, self.seal())['checks']
        self.assertEqual(checks['performance']['status'], 'not_verified')
        self.assertEqual(checks['devices']['status'], 'failed')

    def test_reject_invalid_settings_and_unsupported_success_claims(self):
        for name, changes in [
                ('performance', dict(scales=[dict(status='passed')] * 3)),
                ('operations', dict(violations=['1_pending'])), ('handoff', dict(resume_ms=501)),
                ('devices', dict(distinct=1)), ('engines', dict(required=1)),
                ('recovery', dict(rpo_ms=1001)), ('recovery', dict(policy_digest='a' * 64)),
                ('release', dict(policy_digest='b' * 64)), ('release', dict(targets={}))]:
            with self.subTest(check=name):
                rows = deepcopy(self.rows)
                rows['project']['checks'][name].update(changes)
                self.invoke(1, self.seal(rows))
        self.rows['project']['settings']['samples'] = True
        self.invoke(1, self.seal())

    def test_server_receipt_does_not_replace_or_extend_the_signed_desktop_matrix(self):
        for replace in (False, True):
            rows = self.extended_bundle()
            targets = rows['project']['checks']['release']['targets']
            if replace:
                del targets['win-x64']
            targets['linux-x64'] = dict(bytes=3, sha256=digest(b'linux-x64'))
            with self.subTest(replace=replace):
                result = self.invoke(1, self.seal(rows, schema_version='lumo-upgrade-bundle/v2'))
                self.assertEqual(result['checks']['release']['status'], 'failed')

    def test_intermediate_violations_are_recomputed(self):
        checks = self.rows['project']['checks']
        checks['operations']['queue'][1]['expired'] = 1
        checks['performance']['scales'][1]['http'].update(next_p95_ms=21, next_p99_ms=23)
        report = self.invoke(1, self.seal())
        self.assertEqual(report['checks']['operations']['status'], 'failed')
        self.assertEqual(report['checks']['performance']['status'], 'failed')

    def test_missing_files_tampering_duplicate_keys_and_links(self):
        args = self.seal()
        self.invoke(1, [*args[:-1], 'a' * 64])
        path = self.root / 'thread.trace'
        path.unlink()
        self.invoke(2, args)
        path.write_bytes(b'private-tampered')
        self.invoke(1, args)
        path.unlink()
        path.symlink_to(self.root / 'reply.trace')
        self.assertEqual(self.invoke(1, args)['checks']['thread']['reason'], 'symlink_forbidden')
        (self.root / 'project.json').write_bytes(b'{}')
        self.assertEqual(self.invoke(1, args)['bundle']['reason'], 'digest_mismatch')
        raw = b'{"source":"synthetic","source":"isolated-deployment"}'
        (self.root / 'manifest.json').write_bytes(raw)
        self.assertEqual(self.invoke(1, [*args[:-1], digest(raw)])['bundle']['reason'], 'duplicate_key')

    def test_scope_age_batch_and_origin(self):
        now = datetime.now(timezone.utc)
        for change in [dict(environment_id='wrong'), dict(cluster_uid='wrong'), dict(platform_commit='c' * 40),
                       dict(upstream_commit='c' * 40), dict(source='synthetic'), dict(run_id='wrong'),
                       dict(started_at=timestamp(now - timedelta(days=2))),
                       dict(finished_at=timestamp(now + timedelta(hours=1)))]:
            with self.subTest(change=change):
                self.invoke(1, self.seal(**change))
        for change in [dict(policy_digest='a' * 64), dict(run_id='wrong'), dict(source='fixture'),
                       dict(started_at=timestamp(now - timedelta(minutes=11)))]:
            rows = deepcopy(self.rows)
            rows['thread'].update(change)
            self.invoke(1, self.seal(rows))
        self.rows['project']['started_at'] = (now - timedelta(days=1)).isoformat()
        self.invoke(1, self.seal())

    def test_failure_drills_require_actual_counters(self):
        for name, changes in [('thread', dict(legacy_client_commit='a' * 40)),
                              ('thread', dict(unresolved=dict(pending=1, reclaims=1, replays=0))),
                              ('reply', dict(consumed=True)), ('reply', dict(devices=1)),
                              ('reply', dict(read_only_consumed=1)), ('reply', dict(lost_ack_resends=1)),
                              ('reply', dict(lost_acks=0)),
                              ('quota', dict(instances=1)), ('quota', dict(woken=69)), ('quota', dict(backlog=99)),
                              ('quota', dict(other_tenant_wakes=0)), ('quota', dict(drafts_sent=1)),
                              ('quota', dict(drafts_after=2)), ('quota', dict(inflight_wakes=1)),
                              ('candidate', dict(tested_sha='d' * 40)), ('candidate', dict(run_attempt=1)),
                              ('candidate', dict(passed_jobs=['build'])), ('candidate', dict(stale_evidence_retained=False))]:
            with self.subTest(drill=name, changed=changes):
                rows = deepcopy(self.rows)
                rows[name]['observed'].update(changes)
                self.invoke(1, self.seal(rows))
        self.rows['thread']['observed']['after_commit']['executions'] = 2
        self.rows['candidate']['observed']['rejections']['missing_log'] = 0
        report = self.invoke(1, self.seal())
        self.assertEqual(report['checks']['candidate']['reason'], 'missing_rejection_sample')
        self.rows['candidate']['observed']['rejections']['missing_log'] = 1
        self.rows['candidate']['observed']['incorrect_passes']['late_success'] = 1
        report = self.invoke(1, self.seal())
        self.assertEqual(report['checks']['thread']['status'], 'failed')
        self.assertEqual(report['checks']['candidate']['status'], 'failed')


if __name__ == '__main__':
    unittest.main()
