#!/usr/bin/env python3
"""Opt-in project progress HTTP timings and read-only deployment checks.

Use an isolated, fully migrated environment and a project with more visible
tasks than --page-size. The default only describes the check. The measured
request includes connection establishment and response transfer, not rendering.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import http.client
import json
import math
import os
from pathlib import Path
import subprocess
import time
from urllib.parse import quote, urlencode, urlsplit


class Failure(Exception):
    """Only fixed diagnostics may reach the evidence report."""


ENV = ('LUMO_CHECK_PROGRESS_URL', 'LUMO_CHECK_REALM', 'LUMO_CHECK_PROJECT_ID',
       'LUMO_CHECK_TOKEN', 'LUMO_CHECK_PGSERVICE')
MIGRATIONS = Path(__file__).resolve().parent / 'migrations'
SCALES = (10_000, 100_000, 1_000_000)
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


def query_database(sql, project, extra=None):
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'PGSERVICEFILE', 'PGPASSFILE',
                                    'LUMO_CHECK_REALM', 'LUMO_CHECK_PROJECT_ID') if k in os.environ}
    env.update(extra or {})
    env.update(LUMO_CHECK_PROJECT_ID=project, PGSERVICE=os.environ['LUMO_CHECK_PGSERVICE'], PGCONNECT_TIMEOUT='5',
               PGOPTIONS='-c default_transaction_read_only=on')
    try:
        result = subprocess.run(['psql', '-X', '-qAtw', '-v', 'ON_ERROR_STOP=1'], input=sql,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                check=True, timeout=12, env=env)
        data = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise Failure('database_check_failed') from None
    if not isinstance(data, dict) or data.get('read_only') is not True:
        raise Failure('database_schema_unverified')
    return data


def snapshot(project=None):
    data = query_database(SQL, project or os.environ['LUMO_CHECK_PROJECT_ID'])
    if data.get('schema') is not True:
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


def fetch(url, query, *, token=None, timeout=10):
    conn = http.client.HTTPSConnection(url.hostname, url.port, timeout=timeout)
    token = token or os.environ['LUMO_CHECK_TOKEN']
    headers = {'Cache-Control': 'no-cache'}
    if url.path.startswith('/v1/'):
        headers.update({'Authorization': 'Bearer ' + token, 'X-Lumo-Realm': os.environ['LUMO_CHECK_REALM']})
    else:
        # The DSH account proxy authenticates the browser session cookie.
        headers['Cookie'] = 'lumo_auth_session=' + quote(token, safe='')
    try:
        start = time.perf_counter_ns()
        conn.request('GET', url.path + ('?' + urlencode(query) if query else ''), headers=headers)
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


def measure(opts, url, project, expected=None):
    query = dict(scope=opts.scope, project_id=project, limit=opts.page_size)

    def pair(_):
        page, first_ms = fetch(url, query, timeout=opts.request_timeout)
        total, seen, cursor = validate(page, project, opts.page_size, 0)
        if expected is not None and total != expected:
            raise Failure('visible_scale_mismatch')
        page, next_ms = fetch(url, dict(query, cursor=cursor), timeout=opts.request_timeout)
        count, ids, next_cursor = validate(page, project, opts.page_size, opts.page_size)
        if seen & ids or total != count or next_cursor == cursor:
            raise Failure('inconsistent_page_pair')
        return first_ms, next_ms, total

    started = time.perf_counter()
    if opts.concurrency == 1:
        results = [pair(i) for i in range(opts.samples)]
    else:
        with ThreadPoolExecutor(max_workers=opts.concurrency) as pool:
            jobs = [pool.submit(pair, i) for i in range(opts.samples)]
            try:
                results = [job.result() for job in jobs]
            finally:
                for job in jobs:
                    job.cancel()
    elapsed = max(time.perf_counter() - started, 1e-9)
    first, following, totals = zip(*results)
    report = dict(pairs=len(results), visible_min=min(totals), visible_max=max(totals))
    # Nearest rank, rounded upward. Keep the single-project v1 keys intact.
    detailed = expected is not None or opts.concurrency > 1
    for name, values in [('first', first), ('next', following)]:
        ordered = sorted(values)
        for p in ((50, 95, 99) if detailed else (95,)):
            report[f'{name}_p{p}_ms'] = math.ceil(ordered[math.ceil(p * len(values) / 100) - 1])
    if detailed:
        report.update(elapsed_ms=math.ceil(elapsed * 1000), requests_per_second=round(2 * len(results) / elapsed, 2))
    return report


def endpoint():
    url = urlsplit(os.environ['LUMO_CHECK_PROGRESS_URL'])
    if (url.scheme != 'https' or not url.hostname or url.username is not None or url.query or url.fragment or
            url.path not in ('/v1/workforce/progress', '/lumo/api/workforce/progress')):
        raise Failure('invalid_progress_endpoint')
    return url


def queue_limits(opts):
    if (not 1 <= opts.delivery_max <= 32 or (opts.replicas or 0) <= 0 or opts.max_pending is None or
            min(opts.max_pending, opts.max_deferred, opts.max_age_seconds) < 0):
        raise Failure('invalid_queue_budgets')
    return dict(pending=opts.max_pending, deferred=opts.max_deferred, claimed=opts.delivery_max * opts.replicas,
                expired=0, invalid=0, oldest_seconds=opts.max_age_seconds)


def check_scale(opts, project, expected=None):
    report = dict(status='failed')
    if expected is not None:
        report['expected_visible'] = expected
    try:
        url = endpoint()
        report['before'] = snapshot(project)
        started = time.monotonic()
        try:
            report['http'] = measure(opts, url, project, expected)
        finally:
            report['after'] = snapshot(project)
            delta = report['after']['pending'] - report['before']['pending']
            report['queue_trend'] = dict(pending_delta=delta, interval_ms=math.ceil((time.monotonic() - started) * 1000))
        limits = queue_limits(opts)
        failures = [phase + '_' + key for phase in ('before', 'after') for key, cap in limits.items()
                    if report[phase][key] > cap]
        failures.extend(key for key in ('first_p95_ms', 'next_p95_ms') if report['http'][key] > opts.max_p95_ms)
        report.update(status='failed' if failures else 'passed', violations=failures)
    except Failure as err:
        report['error'] = str(err)
    except Exception:
        report['error'] = 'invalid_configuration_or_response'
    return report


def arguments(parser):
    parser.add_argument('--samples', type=int, default=20)
    parser.add_argument('--page-size', type=int, default=50)
    parser.add_argument('--scope', choices=['mine', 'department', 'all'], default='mine')
    parser.add_argument('--max-p95-ms', type=int)
    parser.add_argument('--max-pending', type=int)
    parser.add_argument('--max-deferred', type=int, default=0)
    parser.add_argument('--max-age-seconds', type=int, default=300)
    parser.add_argument('--replicas', type=int, help='Number of live Governance replicas')
    parser.add_argument('--delivery-max', type=int, default=4, help='Concurrent deliveries per replica (1..32)')
    parser.add_argument('--concurrency', type=int, default=1, help='Simultaneous cursor pairs per project (1..16)')
    parser.add_argument('--request-timeout', type=int, default=10, help='HTTPS socket timeout in seconds (1..120)')


def run(opts):
    try:
        queue_limits(opts)
    except Failure:
        return dict(status='failed', error='invalid_budgets_or_sample_size')
    if (not 20 <= opts.samples <= 200 or not 1 <= opts.page_size <= 200 or
            not 1 <= opts.concurrency <= 16 or not 1 <= opts.request_timeout <= 120 or
            (opts.max_p95_ms or 0) <= 0):
        return dict(status='failed', error='invalid_budgets_or_sample_size')
    if not opts.matrix:
        if not all(os.environ.get(k, '').strip() for k in ENV):
            return dict(status='failed', error='missing_environment')
        return check_scale(opts, os.environ['LUMO_CHECK_PROJECT_ID'])
    checks = []
    for size in SCALES:
        keys = matrix_env(size)
        missing = [k for k in keys if not os.environ.get(k, '').strip()]
        if missing:
            checks.append(dict(status='not_verified', expected_visible=size, missing=missing))
        else:
            checks.append(check_scale(opts, os.environ[keys[-1]], size))
    return dict(status=combined_status(checks), scales=checks)


def matrix_env(size):
    return [k for k in ENV if k != 'LUMO_CHECK_PROJECT_ID'] + [f'LUMO_CHECK_PROJECT_ID_{size}']


def combined_status(checks):
    if any(c['status'] == 'failed' for c in checks):
        return 'failed'
    return 'passed' if checks and all(c['status'] == 'passed' for c in checks) else 'not_verified'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--matrix', action='store_true', help='Measure 10k, 100k and 1M visible task projects')
    arguments(parser)
    opts = parser.parse_args(argv)
    if not opts.execute:
        required = sorted(set(k for size in SCALES for k in matrix_env(size))) if opts.matrix else ENV
        print(json.dumps(dict(status='plan_only', required_environment=required,
                              required_flags=['--execute', '--max-p95-ms', '--max-pending', '--replicas'])))
        return 0
    report = dict(started_at=datetime.now(timezone.utc).isoformat(), settings=vars(opts), **run(opts))
    print(json.dumps(report, sort_keys=True))
    return {'passed': 0, 'failed': 1, 'not_verified': 2}[report['status']]


if __name__ == '__main__':
    raise SystemExit(main())
