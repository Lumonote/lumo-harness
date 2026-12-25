#!/usr/bin/env python3
"""Collect read-only project acceptance evidence. No writes, fault injection,
restore or installer execution. Without --execute, print requirements only.
Use --only repeatedly to select checks. Exit 0 passed/plan, 1 failed, 2 incomplete.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import time
from urllib.parse import quote

HERE = Path(__file__).resolve().parent


def sibling(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), HERE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check = sibling('project-readiness')
evidence = sibling('production-evidence')
DATABASE = ['LUMO_CHECK_REALM', 'LUMO_CHECK_PROJECT_ID', 'LUMO_CHECK_PGSERVICE']
BUDGETS = ['max_pending', 'replicas']
REQUIRED = {
    'performance': (sorted({key for size in check.SCALES for key in check.matrix_env(size)}), BUDGETS + ['max_p95_ms']),
    'operations': (DATABASE, BUDGETS),
    'handoff': (DATABASE + ['LUMO_CHECK_PLAN_ID', 'LUMO_CHECK_TASK_ID', 'LUMO_CHECK_PROGRESS_URL',
                            'LUMO_CHECK_TOKEN', 'LUMO_CHECK_PEER_TOKEN'], ['max_resume_ms']),
    'devices': (DATABASE, []),
    'engines': (DATABASE, []),
    'recovery': (['LUMO_CHECK_POLICY', 'LUMO_CHECK_OBSERVATIONS', 'LUMO_CHECK_EVIDENCE_ROOT'], []),
    'release': (['LUMO_CHECK_POLICY', 'LUMO_CHECK_ARTIFACT_DIR'], []),
}


def require(condition, error):
    if not condition:
        raise check.Failure(error)


def observe(opts):
    require(1 <= opts.hours <= 168, 'invalid_observation_window')
    sql = (HERE / 'project-observation.sql').read_text(encoding='utf-8')
    data = check.query_database(sql, os.environ['LUMO_CHECK_PROJECT_ID'], {
        'LUMO_CHECK_HOURS': str(opts.hours), 'LUMO_CHECK_TASK_ID': os.environ.get('LUMO_CHECK_TASK_ID', '')})
    require(data.get('active') is True, 'project_not_active_in_database')
    require(all(evidence.integer(data.get(k)) for k in ('recoveries', 'devices', 'engines')) and
            (evidence.integer(data.get('resume_p95_ms')) if data['recoveries'] else data.get('resume_p95_ms') is None),
            'invalid_observation')
    return data


def anomalies(data):
    rows = data.get('anomalies')
    require(isinstance(rows, list) and len(rows) <= 20, 'invalid_anomalies')
    keys = {'task_ref', 'run_ref', 'attempt', 'deliveries', 'reason', 'resumed_attempt', 'resume_ms'}
    for row in rows:
        require(isinstance(row, dict) and set(row) == keys and
                all(isinstance(row[k], str) and re.fullmatch('[a-f0-9]{24}', row[k]) for k in ('task_ref', 'run_ref')) and
                row['reason'] in ('expired', 'deferred', 'node_lost', 'failed') and
                evidence.integer(row['attempt'], 1) and evidence.integer(row['deliveries']) and
                ((row['resume_ms'] is None and row['resumed_attempt'] is None) or
                 (evidence.integer(row['resume_ms']) and evidence.integer(row['resumed_attempt']) and
                  row['resumed_attempt'] == row['attempt'] + 1)), 'invalid_anomaly')
    return rows


def operations(opts):
    limits = check.queue_limits(opts)
    require(1 <= opts.interval_seconds <= 60 and 2 <= opts.observations <= 10 and 1 <= opts.hours <= 168,
            'invalid_observation_window')
    start = time.monotonic()
    points, violations = [], []
    for index in range(opts.observations):
        if index:
            time.sleep(opts.interval_seconds)
        sample = check.snapshot()
        points.append(dict(elapsed_ms=math.ceil((time.monotonic() - start) * 1000), **sample))
        violations.extend(f'{index}_{key}' for key, cap in limits.items() if sample[key] > cap)
    data = observe(opts)
    delta = {key: points[-1][key] - points[0][key] for key in limits}
    return dict(status='failed' if violations else 'passed', queue_scope='shared', queue=points, delta=delta,
                violations=violations, recoveries=data['recoveries'], resume_p95_ms=data['resume_p95_ms'],
                anomalies=anomalies(data))


def handoff(opts):
    require(opts.max_resume_ms > 0 and 1 <= opts.request_timeout <= 120, 'invalid_handoff_budget')
    tokens = [os.environ[k] for k in ('LUMO_CHECK_TOKEN', 'LUMO_CHECK_PEER_TOKEN')]
    require(tokens[0] != tokens[1], 'distinct_accounts_required')
    url = check.endpoint()
    project, plan, task = (os.environ['LUMO_CHECK_' + key] for key in ('PROJECT_ID', 'PLAN_ID', 'TASK_ID'))
    require(project not in ('.', '..') and '/' not in project and '\\' not in project, 'invalid_project_id')
    prefix = url.path.removesuffix('/workforce/progress')
    url = url._replace(path=prefix + '/projects/' + quote(project, safe='') + '/plans')
    users, revisions, receipts = set(), set(), []
    for token in tokens:
        page, _ = check.fetch(url, dict(id=plan, delivery=1), token=token, timeout=opts.request_timeout)
        require(isinstance(page, dict) and page.get('realm') == os.environ['LUMO_CHECK_REALM'] and
                page.get('project') == project and page.get('id') == plan and evidence.text(page.get('user')) and
                evidence.integer(page.get('revision'), 1) and isinstance(page.get('items'), list), 'invalid_plan_scope')
        users.add(page['user'])
        revisions.add(page['revision'])
        matches = [item for item in page['items'] if isinstance(item, dict) and item.get('task') == task]
        require(len(matches) == 1, 'handoff_not_visible')
        item = matches[0]
        require(item.get('state') == item.get('receipt') == 'COMPLETED' and evidence.text(item.get('run')) and
                evidence.integer(item.get('attempt'), 2) and isinstance(item.get('manifest'), str) and
                evidence.SHA.fullmatch(item['manifest']), 'invalid_handoff_receipt')
        receipts.append((item['run'], item['attempt'], item['manifest']))
    require(len(users) == 2 and len(revisions) == 1 and receipts[0] == receipts[1], 'inconsistent_accounts_or_receipts')
    data = observe(opts)
    require(data['recoveries'] and receipts[0] == (data.get('focus_run'), data.get('focus_attempt'), data.get('focus_manifest'))
            and evidence.integer(data.get('focus_ms')), 'cross_node_recovery_unconfirmed')
    return dict(status='passed' if data['focus_ms'] <= opts.max_resume_ms else 'failed',
                accounts=2, attempt=data['focus_attempt'], resume_ms=data['focus_ms'], max_resume_ms=opts.max_resume_ms)


def recovery():
    policy = evidence.load(os.environ['LUMO_CHECK_POLICY'])
    observations = evidence.load(os.environ['LUMO_CHECK_OBSERVATIONS'])
    report = evidence.evaluate(policy, observations, os.environ['LUMO_CHECK_EVIDENCE_ROOT'])
    result = dict(status='passed' if report['passed'] else 'failed', evidence_status=report['evidence_status'],
                  policy_digest=report['policy_digest'], observations_digest=report['observations_digest'],
                  files_checked=len(report['verified_files']), violations=report['failures'])
    if report['passed']:
        pitr = next(x['observed'] for x in observations['checks'] if x['scenario'] == 'pitr_restore')
        result.update(rpo_ms=pitr['rpo_ms'], rto_ms=pitr['rto_ms'])
    return result


def installer_budgets():
    # .github/workflows/release.yml builds the signed desktop matrix separately
    # from the remote server archives. Both use the runtime size budget file.
    targets = evidence.load(HERE.parent / 'desktop/runtime-size-budgets.json')['targets']
    desktop = ('darwin-arm64', 'darwin-x64', 'win-x64')
    require(isinstance(targets, dict) and set(desktop) <= targets.keys(), 'missing_installer_budget')
    return {name: targets[name] for name in desktop}


def release():
    policy = evidence.parse_policy(evidence.load(os.environ['LUMO_CHECK_POLICY']))
    # The production policy's release is a Helm name. build-runtime.mjs
    # obtains the installer version independently from the platform package.
    version = evidence.load(HERE.parent / 'package.json')['version']
    budgets = installer_budgets()
    root = Path(os.environ['LUMO_CHECK_ARTIFACT_DIR'])
    require(root.is_dir() and not root.is_symlink(), 'invalid_artifact_directory')
    receipts = list(root.glob('*.release.json'))
    require(len(receipts) == len(budgets), 'missing_or_extra_installers')
    results = {}
    for path in receipts:
        data = evidence.load(path)
        target = data.get('target')
        require(target in budgets and target not in results and type(data.get('schemaVersion')) is int and
                data['schemaVersion'] == 1, 'invalid_installer_target')
        mac = target.startswith('darwin-')
        name = path.name.removesuffix('.release.json')
        require(data.get('artifact') == name and name.endswith('.dmg' if mac else '.exe') and
                '-unsigned.' not in name and '\\' not in name and evidence.integer(data.get('bytes'), 1),
                'invalid_installer_name_or_size')
        require(data.get('sourceRevision') == policy['platform_commit'] and
                data.get('upstreamRevision') == policy['upstream_commit'] and
                data.get('version') == version, 'installer_identity_mismatch')
        runtime = data['runtime']
        require(all(evidence.integer(runtime.get(k), 1, budgets[target]['total'][k])
                    for k in ('contentBytes', 'fileCount')), 'invalid_runtime_size')
        signing, receipt = data['signing'], data['receipt']
        require(signing.get('status') == 'signed' and signing.get('certificate') is True, 'unsigned_installer')
        if mac:
            require(receipt == data.get('notarization') and receipt.get('status') == 'Accepted' and
                    re.fullmatch('[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', receipt.get('id', '')),
                    'invalid_notarization')
        else:
            require(receipt.get('status') == 'signed' and re.fullmatch('[a-fA-F0-9]{40}', receipt.get('thumbprint', '')),
                    'invalid_signing_receipt')
        source = root / name
        require(not source.is_symlink() and source.is_file() and source.stat().st_size == data['bytes'],
                'missing_or_changed_installer')
        digest = hashlib.sha256()
        with source.open('rb') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(block)
        require(digest.hexdigest() == data.get('sha256'), 'installer_digest_mismatch')
        require(all(entry['sha256'] != digest.hexdigest() for entry in results.values()), 'duplicate_installer')
        results[target] = dict(bytes=data['bytes'], sha256=digest.hexdigest())
    return dict(status='passed', evidence_status='installer-files-and-receipts-only',
                policy_digest=evidence.digest(policy), targets=results)


def execute(name, opts):
    env, flags = REQUIRED[name]
    missing = [key for key in env if not os.environ.get(key, '').strip()]
    absent = ['--' + f.replace('_', '-') for f in flags if getattr(opts, f) is None]
    # A partial matrix is useful, so let readiness report absence per scale.
    if absent or (missing and name != 'performance'):
        return dict(status='not_verified', missing=missing + absent)
    try:
        if name == 'performance':
            return check.run(opts)
        if name == 'operations':
            return operations(opts)
        if name == 'handoff':
            return handoff(opts)
        if name in ('devices', 'engines'):
            count = observe(opts)[name]
            return dict(status='passed' if count >= 2 else 'failed', distinct=count, required=2)
        if name == 'recovery':
            return recovery()
        return release()
    except check.Failure as err:
        return dict(status='failed', error=str(err))
    except Exception:
        # Keep credentials, paths, database errors and response bytes out of reports.
        return dict(status='failed', error='invalid_configuration_or_evidence')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--only', action='append', choices=list(REQUIRED))
    parser.add_argument('--hours', type=int, default=24, help='Project event window (1..168 hours)')
    parser.add_argument('--observations', type=int, default=3, help='Queue snapshots (2..10)')
    parser.add_argument('--interval-seconds', type=int, default=5, help='Delay between snapshots (1..60 seconds)')
    parser.add_argument('--max-resume-ms', type=int, help='Handoff budget from lost attempt end to new attempt start')
    check.arguments(parser)
    opts = parser.parse_args(argv)
    opts.matrix = True
    selected = list(dict.fromkeys(opts.only or REQUIRED))
    if not opts.execute:
        checks = {name: dict(environment=REQUIRED[name][0],
                             flags=['--' + f.replace('_', '-') for f in REQUIRED[name][1]]) for name in selected}
        print(json.dumps(dict(status='plan_only', execute_with='--execute', checks=checks)))
        return 0
    started = datetime.now(timezone.utc).isoformat()
    checks = {name: execute(name, opts) for name in selected}
    status = check.combined_status(checks.values())
    print(json.dumps(dict(status=status, started_at=started, settings=vars(opts), checks=checks), sort_keys=True))
    return {'passed': 0, 'failed': 1, 'not_verified': 2}[status]


if __name__ == '__main__':
    raise SystemExit(main())
