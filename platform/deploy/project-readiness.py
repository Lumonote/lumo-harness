#!/usr/bin/env python3
"""Opt-in project progress HTTP timings and read-only deployment checks.

Use an isolated, fully migrated environment and a project with more visible
tasks than --page-size. The default only describes the check. The measured
request includes connection establishment and response transfer, not rendering.
"""
import argparse
from datetime import datetime, timezone
import http.client
import json
import math
import os
from pathlib import Path
import subprocess
import time
from urllib.parse import urlencode, urlsplit


class Failure(Exception):
    """Only fixed diagnostics may reach the evidence report."""


ENV = ('LUMO_CHECK_PROGRESS_URL', 'LUMO_CHECK_REALM', 'LUMO_CHECK_PROJECT_ID',
       'LUMO_CHECK_TOKEN', 'LUMO_CHECK_PGSERVICE')
MIGRATIONS = Path(__file__).resolve().parent / 'migrations'
MAX_BYTES = 16 * 1024 * 1024
# psql reads project/realm as literal values, never as identifiers or SQL.
SQL = r"""
\getenv project LUMO_CHECK_PROJECT_ID
\getenv realm LUMO_CHECK_REALM
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SELECT json_build_object(
  'read_only', current_setting('transaction_read_only')='on',
  'versions', (SELECT json_agg(version) FROM lumo_schema_migrations),
  'project', EXISTS(SELECT FROM projects WHERE realm=:'realm' AND id=:'project' AND status='active'),
  'schema', to_regclass('governance_project_plans') IS NOT NULL
    AND to_regclass('governance_progress_heads') IS NOT NULL
    AND to_regclass('governance_report_inbox') IS NOT NULL
    AND to_regclass('governance_recovery_approvals') IS NOT NULL
    AND to_regclass('governance_inbox_reminders') IS NOT NULL,
  'pending', count(*),
  'deferred', count(*) FILTER (WHERE q.last_error<>''),
  'claimed', count(*) FILTER (WHERE q.lease_until>statement_timestamp()),
  'expired', count(*) FILTER (WHERE q.lease_until<=statement_timestamp()),
  'invalid', count(*) FILTER (WHERE r.id IS NULL OR
    (q.delivery_token IS NULL)<>(q.lease_until IS NULL) OR
    (q.lease_until IS NOT NULL AND q.delivery_attempts<1)),
  'oldest_seconds', ceil(greatest(0,extract(epoch FROM statement_timestamp()-min(r.created_at))))::bigint)
FROM governance_task_scheduling q LEFT JOIN governance_task_runs r ON r.id=q.run_id AND r.realm=q.realm
WHERE q.delivered_at IS NULL;
ROLLBACK;
"""


def snapshot():
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'PGSERVICEFILE', 'PGPASSFILE',
                                    'LUMO_CHECK_REALM', 'LUMO_CHECK_PROJECT_ID') if k in os.environ}
    env.update(PGSERVICE=os.environ['LUMO_CHECK_PGSERVICE'], PGCONNECT_TIMEOUT='5',
               PGOPTIONS='-c default_transaction_read_only=on')
    try:
        result = subprocess.run(['psql', '-X', '-qAtw', '-v', 'ON_ERROR_STOP=1'], input=SQL,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                check=True, timeout=12, env=env)
        data = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise Failure('database_check_failed') from None
    if not isinstance(data, dict) or data.get('read_only') is not True or data.get('schema') is not True:
        raise Failure('database_schema_unverified')
    if data.get('project') is not True:
        raise Failure('project_not_active_in_database')
    expected = {f.stem for f in MIGRATIONS.glob('*.sql')}
    versions = data.get('versions')
    if not expected or not isinstance(versions, list) or not expected.issubset(versions):
        raise Failure('migration_record_missing')
    keys = ('pending', 'deferred', 'claimed', 'expired', 'invalid', 'oldest_seconds')
    if any(type(data.get(k)) is not int or data[k] < 0 for k in keys):
        raise Failure('invalid_queue_observation')
    return dict(migrations_checked=len(expected), **{k: data[k] for k in keys})


def fetch(url, query):
    conn = http.client.HTTPSConnection(url.hostname, url.port, timeout=10)
    headers = {'Authorization': 'Bearer ' + os.environ['LUMO_CHECK_TOKEN'],
               'X-Lumo-Realm': os.environ['LUMO_CHECK_REALM'], 'Cache-Control': 'no-cache'}
    try:
        start = time.perf_counter_ns()
        conn.request('GET', url.path + '?' + urlencode(query), headers=headers)
        response = conn.getresponse()
        if response.status != 200:
            raise Failure('progress_http_error')
        body = response.read(MAX_BYTES + 1)
        elapsed = (time.perf_counter_ns() - start) / 1_000_000
        if len(body) > MAX_BYTES:
            raise Failure('progress_response_too_large')
        return json.loads(body), elapsed
    except (OSError, ValueError, http.client.HTTPException):
        raise Failure('progress_request_failed') from None
    finally:
        conn.close()


def validate(page, project, limit, offset):
    if not isinstance(page, dict) or page.get('summary_scope') != 'filtered_scope':
        raise Failure('invalid_summary_scope')
    summary, items, cursor = page.get('summary'), page.get('items'), page.get('next_cursor')
    total = summary.get('total') if isinstance(summary, dict) else None
    if type(total) is not int or total <= limit:
        raise Failure('need_two_visible_pages')
    if not isinstance(items, list) or len(items) != min(limit, total - offset):
        raise Failure('incomplete_page')
    if not isinstance(cursor, str) or len(cursor) > 4096 or bool(cursor) != (total > offset + limit):
        raise Failure('invalid_cursor')
    ids = set()
    for entry in items:
        task = entry.get('task') if isinstance(entry, dict) else None
        if not isinstance(task, dict) or task.get('project_id') != project:
            raise Failure('project_scope_mismatch')
        key = task.get('id')
        if not isinstance(key, str) or not key or key in ids:
            raise Failure('invalid_task_id')
        ids.add(key)
    return total, ids, cursor


def measure(opts, url):
    first, following, totals = [], [], []
    project = os.environ['LUMO_CHECK_PROJECT_ID']
    query = dict(scope=opts.scope, project_id=project, limit=opts.page_size)
    for _ in range(opts.samples):
        page, ms = fetch(url, query)
        total, seen, cursor = validate(page, project, opts.page_size, 0)
        first.append(ms)
        page, ms = fetch(url, dict(query, cursor=cursor))
        count, ids, next_cursor = validate(page, project, opts.page_size, opts.page_size)
        if seen & ids or total != count or next_cursor == cursor:
            raise Failure('inconsistent_page_pair')
        following.append(ms)
        totals.append(total)
    # Nearest-rank P95. Round upward to avoid displaying a failing budget as passing.
    rank = math.ceil(0.95 * opts.samples) - 1
    return dict(pairs=len(first), visible_min=min(totals), visible_max=max(totals),
                first_p95_ms=math.ceil(sorted(first)[rank]), next_p95_ms=math.ceil(sorted(following)[rank]))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--samples', type=int, default=20)
    parser.add_argument('--page-size', type=int, default=50)
    parser.add_argument('--scope', choices=['mine', 'department', 'all'], default='mine')
    parser.add_argument('--max-p95-ms', type=int)
    parser.add_argument('--max-pending', type=int)
    parser.add_argument('--max-deferred', type=int, default=0)
    parser.add_argument('--max-age-seconds', type=int, default=300)
    parser.add_argument('--replicas', type=int, help='Number of live Governance replicas')
    opts = parser.parse_args(argv)
    if not opts.execute:
        print(json.dumps(dict(status='plan_only', required_environment=ENV,
                              required_flags=['--execute', '--max-p95-ms', '--max-pending', '--replicas'])))
        return 0
    report = dict(started_at=datetime.now(timezone.utc).isoformat(), settings=vars(opts), status='failed')
    try:
        if (not 20 <= opts.samples <= 200 or not 1 <= opts.page_size <= 200 or
                (opts.max_p95_ms or 0) <= 0 or (opts.replicas or 0) <= 0 or opts.max_pending is None or
                min(opts.max_pending, opts.max_deferred, opts.max_age_seconds) < 0):
            raise Failure('invalid_budgets_or_sample_size')
        if not all(os.environ.get(k, '').strip() for k in ENV):
            raise Failure('missing_environment')
        url = urlsplit(os.environ['LUMO_CHECK_PROGRESS_URL'])
        if (url.scheme != 'https' or not url.hostname or url.username is not None or url.query or url.fragment or
                url.path not in ('/v1/workforce/progress', '/lumo/api/workforce/progress')):
            raise Failure('invalid_progress_endpoint')
        report['before'] = snapshot()
        report['http'] = measure(opts, url)
        report['after'] = snapshot()
        limits = dict(pending=opts.max_pending, deferred=opts.max_deferred, claimed=4 * opts.replicas,
                      expired=0, invalid=0, oldest_seconds=opts.max_age_seconds)
        failures = [phase + '_' + key for phase in ('before', 'after') for key, cap in limits.items()
                    if report[phase][key] > cap]
        failures.extend(key for key in ('first_p95_ms', 'next_p95_ms') if report['http'][key] > opts.max_p95_ms)
        report.update(status='failed' if failures else 'passed', violations=failures)
    except Failure as err:
        report['error'] = str(err)
    except Exception:
        report['error'] = 'invalid_configuration_or_response'
    print(json.dumps(report, sort_keys=True))
    return int(report['status'] != 'passed')


if __name__ == '__main__':
    raise SystemExit(main())
