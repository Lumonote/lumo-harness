"""Script contracts only. No DB, credentials or service requests are used."""
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'project-readiness.py'
SPEC = importlib.util.spec_from_file_location('project_readiness', SCRIPT)
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)

ENV = dict(zip(check.ENV, ['https://example.invalid/v1/workforce/progress', 'private-realm',
                          'private-project', 'private-token', 'private-service']))
ARGS = ['--execute', '--max-p95-ms', '20', '--max-pending', '12', '--replicas', '1', '--page-size', '2']
QUEUE = dict(pending=4, deferred=0, claimed=2, expired=0, invalid=0, oldest_seconds=5)


def page(first=True):
    return dict(summary_scope='filtered_scope', summary={'total': 3}, next_cursor='private-cursor' if first else '',
                items=[dict(task=dict(id=key, project_id='private-project', title='private-title'))
                       for key in (['a', 'b'] if first else ['c'])])


class ProjectReadiness(unittest.TestCase):
    def invoke(self, args=ARGS, env=ENV):
        output = io.StringIO()
        with patch.dict(os.environ, env, clear=True), redirect_stdout(output):
            code = check.main(args)
        self.assertNotIn('private-', output.getvalue())
        self.assertNotIn('example.invalid', output.getvalue())
        return code, json.loads(output.getvalue())

    def test_default_inert_and_invalid_inputs(self):
        with patch.object(check, 'fetch') as fetch, patch.object(check, 'snapshot') as snapshot:
            self.assertEqual(self.invoke([])[1]['status'], 'plan_only')
            self.assertEqual(self.invoke(['--execute'])[0], 1)
            self.assertEqual(self.invoke(ARGS + ['--samples', '19'])[0], 1)
            self.assertEqual(self.invoke(env={})[0], 1)
            for url in ('http://example.invalid/v1/workforce/progress',
                        'https://u:p@example.invalid/v1/workforce/progress', 'https://example.invalid/other'):
                self.assertEqual(self.invoke(env={**ENV, 'LUMO_CHECK_PROGRESS_URL': url})[0], 1)
            snapshot.assert_not_called()
            fetch.assert_not_called()

    def test_nearest_rank_and_real_cursor_pairs(self):
        timings = [(page(first), i * (1 if first else 2)) for i in range(1, 21) for first in (True, False)]
        with patch.object(check, 'fetch', side_effect=timings) as fetch, patch.object(check, 'snapshot', return_value=QUEUE):
            code, result = self.invoke()
        self.assertEqual((code, result['violations']), (1, ['next_p95_ms']))
        self.assertEqual(result['http'], dict(pairs=20, first_p95_ms=19, next_p95_ms=38, visible_min=3, visible_max=3))
        self.assertEqual(fetch.call_count, 40)
        self.assertNotIn('cursor', fetch.call_args_list[0].args[1])
        self.assertEqual(fetch.call_args_list[1].args[1]['cursor'], 'private-cursor')

    def test_no_pass_on_incomplete_overlapping_or_wrong_project(self):
        first, second = page(), page(False)
        overlap = page(False)
        overlap['items'][0]['task']['id'] = 'a'
        wrong = page()
        wrong['items'][0]['task']['project_id'] = 'other'
        for a, b in [(dict(first, next_cursor=''), second), (first, overlap), (wrong, second),
                     (first, dict(second, items=[])), (dict(first, summary={'total': 2}), second)]:
            with patch.object(check, 'snapshot', return_value=QUEUE), patch.object(check, 'fetch', side_effect=[(a, 1), (b, 1)]):
                code, result = self.invoke()
                self.assertEqual(code, 1)
                self.assertNotIn('http', result)
                self.assertNotEqual(result['error'], 'invalid_configuration_or_response')

    def test_queue_and_lease_budgets(self):
        with patch.object(check, 'fetch', side_effect=[(page(), 1), (page(False), 2)] * 20), patch.object(
                check, 'snapshot', side_effect=[dict(QUEUE, expired=1, invalid=1),
                                               dict(QUEUE, pending=13, claimed=5, oldest_seconds=301, deferred=1)]):
            code, result = self.invoke()
        self.assertEqual(code, 1)
        self.assertCountEqual(result['violations'], ['before_expired', 'before_invalid', 'after_pending',
                                                     'after_claimed', 'after_oldest_seconds', 'after_deferred'])

    def test_migrations_and_read_only_database(self):
        versions = [p.stem for p in check.MIGRATIONS.glob('*.sql')]
        data = dict(QUEUE, read_only=True, schema=True, project=True, versions=versions)
        with patch.dict(os.environ, ENV), patch.object(check.subprocess, 'run') as run:
            run.return_value.stdout = json.dumps(data)
            self.assertEqual(check.snapshot(), dict(QUEUE, migrations_checked=len(versions)))
            self.assertIn('READ ONLY;', run.call_args.kwargs['input'])
            self.assertIn('ROLLBACK;', run.call_args.kwargs['input'])
            self.assertNotIn('LUMO_CHECK_TOKEN', run.call_args.kwargs['env'])
            for changed in [dict(versions=versions[:-1]), dict(read_only=False), dict(project=False),
                            dict(schema=False), dict(expired=-1)]:
                run.return_value.stdout = json.dumps({**data, **changed})
                with self.assertRaises(check.Failure):
                    check.snapshot()

    def test_network_and_database_errors_redacted(self):
        with patch.object(check.subprocess, 'run', side_effect=subprocess.TimeoutExpired(['private-dsn'], 1)):
            self.assertEqual(self.invoke()[1]['error'], 'database_check_failed')
        with patch.object(check, 'snapshot', return_value=QUEUE), patch.object(check.http.client, 'HTTPSConnection') as client:
            client.return_value.getresponse.return_value.status = 302
            self.assertEqual(self.invoke()[1]['error'], 'progress_http_error')
            self.assertEqual(client.call_count, 1)
            client.return_value.request.side_effect = OSError('private-token')
            self.assertEqual(self.invoke()[1]['error'], 'progress_request_failed')

    def test_success_requires_both_snapshots_and_all_pages(self):
        with patch.object(check, 'fetch', side_effect=[(page(), 2), (page(False), 3)] * 20), patch.object(
                check, 'snapshot', return_value=QUEUE) as snap:
            code, result = self.invoke()
        self.assertEqual((code, result['status'], snap.call_count), (0, 'passed', 2))


if __name__ == '__main__':
    unittest.main()
