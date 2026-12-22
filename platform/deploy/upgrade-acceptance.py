#!/usr/bin/env python3
"""Verify a sealed, local upgrade acceptance bundle. Never runs drills or probes."""
import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
import math
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('project_acceptance', HERE / 'project-acceptance.py')
project = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(project)
evidence = project.evidence
integer = evidence.integer

IDENTITY = ('environment_id', 'cluster_uid', 'namespace', 'release', 'platform_commit', 'upstream_commit')
DRILLS = ('thread', 'reply', 'quota', 'candidate')
CHECKS = (*project.REQUIRED, *DRILLS)
REPORTS = ('project', *DRILLS)
INCOMPLETE = ('plan_only', 'not_verified', 'skipped')
EXIT = {'passed': 0, 'failed': 1, 'not_verified': 2}
SOURCE = 'isolated-deployment'
LIMIT = 16 * 1024 * 1024


class Issue(Exception):
    def __init__(self, reason, status='failed'):
        self.reason = reason
        self.status = status


def require(condition, reason, status='failed'):
    if not condition:
        raise Issue(reason, status)


def inspect(fn, *args):
    try:
        fn(*args)
        return dict(status='passed')
    except Issue as exc:
        return dict(status=exc.status, reason=exc.reason)
    except FileNotFoundError:
        return dict(status='not_verified', reason='missing_file')
    except (ValueError, KeyError, TypeError, AttributeError, OSError, OverflowError,
            RecursionError, project.check.Failure):
        # Do not leak paths, credentials, input fragments or exception text.
        return dict(status='failed', reason='invalid_report')


def passed(row):
    require(isinstance(row, dict), 'invalid_result')
    require(row.get('status') not in INCOMPLETE, 'not_executed', 'not_verified')
    require(row.get('status') == 'passed', 'check_not_passed')


def sha(value, pattern=evidence.SHA):
    return isinstance(value, str) and bool(pattern.fullmatch(value) and value.strip('0'))


def unique(items):
    result = {}
    for key, value in items:
        require(key not in result, 'duplicate_key')
        result[key] = value
    return result


def read(path, digest=None, trace=False):
    # Only fixed basenames. Check and decode the same bytes.
    require(not path.is_symlink(), 'symlink_forbidden')
    size = path.stat().st_size
    require(path.is_file() and 0 < size <= LIMIT, 'invalid_file')
    with path.open('rb') as stream:
        raw = stream.read(LIMIT + 1)
    require(len(raw) == size, 'file_changed')
    if digest is not None:
        require(sha(digest) and hashlib.sha256(raw).hexdigest() == digest, 'digest_mismatch')
    if trace:
        return
    return json.loads(raw.decode('utf-8'), object_pairs_hook=unique, parse_constant=reject_number)


def reject_number(_):
    raise Issue('invalid_number')


def window(row, start, end):
    first, last = (evidence.instant(row[key]) for key in ('started_at', 'finished_at'))
    require(start <= first < last <= end, 'outside_acceptance_window')
    return first, last


def settings(raw):
    require(raw.get('execute') is True and raw.get('matrix') is True, 'not_executed', 'not_verified')
    only = raw.get('only')
    if only is not None:
        require(isinstance(only, list) and set(only) == set(project.REQUIRED), 'partial_selection', 'not_verified')
    bounds = {
        'samples': (20, 200), 'page_size': (1, 200), 'concurrency': (1, 16), 'request_timeout': (1, 120),
        'observations': (2, 10), 'interval_seconds': (1, 60), 'hours': (1, 168), 'delivery_max': (1, 32),
        'replicas': (1,), 'max_resume_ms': (1,), 'max_p95_ms': (1,), 'max_pending': (),
        'max_deferred': (), 'max_age_seconds': (),
    }
    evidence.exact(raw, set(bounds) | {'scope', 'only', 'execute', 'matrix'})
    require(raw['scope'] in ('mine', 'department', 'all') and
            all(integer(raw[k], *limits) for k, limits in bounds.items()), 'invalid_settings')
    return argparse.Namespace(**raw)


def snapshot(row, limits, timed=False):
    evidence.exact(row, set(limits) | {'migrations_checked'} | ({'elapsed_ms'} if timed else set()))
    require(integer(row['migrations_checked'], 1) and
            row['migrations_checked'] == len(list(project.check.MIGRATIONS.glob('*.sql'))), 'wrong_migration_count')
    require(all(integer(row[k], 0, cap) for k, cap in limits.items()) and
            row['pending'] >= max(row['claimed'], row['deferred']), 'queue_over_budget')


def performance(row, opts, limits):
    scales = row['scales']
    require(isinstance(scales, list) and len(scales) == len(project.check.SCALES), 'partial_matrix', 'not_verified')
    for scale, size in zip(scales, project.check.SCALES):
        passed(scale)
        evidence.exact(scale, ('status', 'expected_visible', 'before', 'after', 'queue_trend', 'http', 'violations'))
        require(scale['violations'] == [] and integer(scale['expected_visible'], size, size), 'wrong_scale_or_violation')
        for phase in ('before', 'after'):
            snapshot(scale[phase], limits)
        trend = scale['queue_trend']
        evidence.exact(trend, ('pending_delta', 'interval_ms'))
        require(type(trend['pending_delta']) is int and
                trend['pending_delta'] == scale['after']['pending'] - scale['before']['pending'] and
                integer(trend['interval_ms'], 1), 'invalid_trend')
        http = scale['http']
        percentiles = [f'{page}_p{p}_ms' for page in ('first', 'next') for p in (50, 95, 99)]
        evidence.exact(http, ['pairs', 'visible_min', 'visible_max', 'elapsed_ms', 'requests_per_second', *percentiles])
        rate = http['requests_per_second']
        require(all(integer(http[k], size, size) for k in ('visible_min', 'visible_max')) and
                integer(http['pairs'], opts.samples, opts.samples) and
                integer(http['elapsed_ms'], 1) and type(rate) in (int, float) and math.isfinite(rate) and rate > 0 and
                all(integer(http[k]) for k in percentiles), 'invalid_measurements')
        for page in ('first', 'next'):
            p50, p95, p99 = (http[f'{page}_p{p}_ms'] for p in (50, 95, 99))
            require(p50 <= p95 <= p99 and p95 <= opts.max_p95_ms, 'invalid_or_slow_pages')


def operations(row, opts, limits):
    queue = row['queue']
    require(row['queue_scope'] == 'shared' and row['violations'] == [] and
            isinstance(queue, list) and len(queue) == opts.observations, 'invalid_observations')
    previous = -opts.interval_seconds * 1000
    for point in queue:
        snapshot(point, limits, timed=True)
        require(integer(point['elapsed_ms'], previous + opts.interval_seconds * 1000), 'invalid_sampling_interval')
        previous = point['elapsed_ms']
    evidence.exact(row['delta'], limits)
    require(all(type(row['delta'][k]) is int and row['delta'][k] == queue[-1][k] - queue[0][k] for k in limits),
            'inconsistent_delta')
    require(integer(row['recoveries']) and
            (integer(row['resume_p95_ms']) if row['recoveries'] else row['resume_p95_ms'] is None),
            'invalid_recovery_observation')
    project.anomalies(row)


def project_check(name, row, opts, policy):
    passed(row)
    if name == 'performance':
        evidence.exact(row, ('status', 'scales'))
        performance(row, opts, project.check.queue_limits(opts))
    elif name == 'operations':
        evidence.exact(row, ('status', 'queue_scope', 'queue', 'delta', 'violations', 'recoveries',
                             'resume_p95_ms', 'anomalies'))
        operations(row, opts, project.check.queue_limits(opts))
    elif name == 'handoff':
        evidence.exact(row, ('status', 'accounts', 'attempt', 'resume_ms', 'max_resume_ms'))
        require(integer(row['accounts'], 2, 2) and integer(row['attempt'], 2)
                and integer(row['max_resume_ms'], opts.max_resume_ms, opts.max_resume_ms)
                and integer(row['resume_ms'], 0, opts.max_resume_ms), 'invalid_handoff')
    elif name in ('devices', 'engines'):
        evidence.exact(row, ('status', 'distinct', 'required'))
        require(integer(row['required'], 2, 2) and integer(row['distinct'], 2), 'insufficient_coverage')
    elif name == 'recovery':
        evidence.exact(row, ('status', 'evidence_status', 'policy_digest', 'observations_digest',
                             'files_checked', 'violations', 'rpo_ms', 'rto_ms'))
        minimum = len(evidence.SCENARIOS) - int(not policy['require_idp']) - int(not policy['require_kms'])
        require(row['evidence_status'] == 'operator-observations-not-independently-attested' and
                row['policy_digest'] == evidence.digest(policy) and sha(row['observations_digest']) and
                integer(row['files_checked'], minimum, 32 * len(evidence.SCENARIOS)) and row['violations'] == [] and
                all(integer(row[k], 0, policy['max_' + k]) for k in ('rpo_ms', 'rto_ms')), 'invalid_recovery')
    elif name == 'release':
        evidence.exact(row, ('status', 'evidence_status', 'policy_digest', 'targets'))
        targets = row['targets']
        evidence.exact(targets, evidence.load(HERE.parent / 'desktop/runtime-size-budgets.json')['targets'])
        for item in targets.values():
            evidence.exact(item, ('bytes', 'sha256'))
            require(integer(item['bytes'], 1) and sha(item['sha256']), 'invalid_installer')
        require(row['evidence_status'] == 'installer-files-and-receipts-only' and
                row['policy_digest'] == evidence.digest(policy) and
                len({item['sha256'] for item in targets.values()}) == len(targets), 'invalid_release')
    else:
        raise Issue('unsupported_check')


def project_report(root, digests, span, policy, checks):
    data = read(root / 'project.json', digests['project'])
    require(data.get('status') != 'plan_only' and 'execute_with' not in data, 'plan_only', 'not_verified')
    evidence.exact(data, ('status', 'settings', 'started_at', 'checks'))
    rows = data['checks']
    require(isinstance(rows, dict) and set(rows) <= set(project.REQUIRED), 'unexpected_project_checks')
    require(data['status'] in EXIT, 'unknown_project_status')
    started = datetime.fromisoformat(data['started_at'])
    require(started.utcoffset() == timedelta(0) and span[0] <= started <= span[1], 'stale_project_report')
    # A genuine partial run may have no budgets at all. Preserve explicit
    # failures, even if missing configuration prevents verifying other rows.
    for name, item in rows.items():
        if item.get('status') != 'passed':
            checks[name] = inspect(passed, item)
    require(data['status'] != 'failed', 'project_failed')
    require(data['status'] != 'not_verified', 'project_not_verified', 'not_verified')
    opts = settings(data['settings'])
    for name, item in rows.items():
        checks[name] = inspect(project_check, name, item, opts, policy)
    require(set(rows) == set(project.REQUIRED), 'partial_project_report', 'not_verified')


# Each counter is measured over one isolated fault case, not a service-wide total.
THREAD_CASES = ('before_send', 'after_commit', 'poll_first', 'legacy_failed')
THREAD_EXPECTED = dict(executions=1, turn='completed', command='completed', settlements=1,
                       cleanups=1, contradictory_writes=0, requeues=0)
REPLY_EXPECTED = dict(accepted=1, consumed=1, read_only_consumed=0, reminders_after_read=1,
                      reconnect_resends=0, lost_ack_resends=0, unconfirmed_state='unknown')
QUOTA_ZERO = ('early_wakes', 'inflight_wakes', 'unauthorized_wakes', 'duplicate_wakes',
              'outbound_replays', 'drafts_sent')
CANDIDATE_BLOCKS = ('content_changed', 'head_changed', 'rerun', 'combination_changed', 'late_success',
                    'no_permission', 'missing_check', 'missing_log')


def exact_values(row, expected):
    evidence.exact(row, expected)
    for key, value in expected.items():
        require(type(row[key]) is type(value) and row[key] == value, 'invariant_failed_' + key)


def thread(row, policy):
    evidence.exact(row, (*THREAD_CASES, 'legacy_client_commit', 'unresolved'))
    legacy = row['legacy_client_commit']
    require(sha(legacy, evidence.COMMIT) and legacy != policy['platform_commit'], 'legacy_client_required')
    for case in THREAD_CASES:
        exact_values(row[case], THREAD_EXPECTED)
    exact_values(row['unresolved'], dict(pending=1, reclaims=0, replays=0))


def reply(row):
    evidence.exact(row, (*REPLY_EXPECTED, 'accounts', 'devices', 'racing_replies', 'read_only_views',
                         'reconnects', 'lost_acks'))
    require(all(integer(row[k], 2) for k in ('accounts', 'devices', 'racing_replies')) and
            all(integer(row[k], 1) for k in ('read_only_views', 'reconnects', 'lost_acks')),
            'insufficient_reply_samples')
    exact_values({key: row[key] for key in REPLY_EXPECTED}, REPLY_EXPECTED)


def quota(row):
    metrics = ('instances', 'backlog', 'eligible', 'woken', 'inflight_blocks', 'cooldown_extensions',
               'peak_per_account_per_round', 'other_tenant_wakes', 'drafts_before', 'drafts_added', 'drafts_after')
    evidence.exact(row, (*metrics, *QUOTA_ZERO))
    require(all(integer(row[k], 1) for k in metrics) and row['instances'] >= 2 and row['backlog'] >= 100,
            'insufficient_contention')
    require(row['other_tenant_wakes'] < row['woken'] == row['eligible'] < row['backlog'] and
            row['peak_per_account_per_round'] == 1, 'invalid_wake_distribution')
    require(row['drafts_before'] + row['drafts_added'] == row['drafts_after'], 'drafts_lost')
    exact_values({key: row[key] for key in QUOTA_ZERO}, dict.fromkeys(QUOTA_ZERO, 0))


def candidate(row):
    evidence.exact(row, ('repository_id', 'workflow_id', 'run_id', 'old_attempt', 'run_attempt',
                         'old_head_sha', 'head_sha', 'tested_sha', 'old_manifest', 'manifest',
                         'required_jobs', 'passed_jobs', 'stale_evidence_retained', 'rejections', 'incorrect_passes'))
    require(all(isinstance(row[k], str) and re.fullmatch('[1-9][0-9]{0,19}', row[k])
                for k in ('repository_id', 'workflow_id', 'run_id')), 'invalid_ci_source')
    require(integer(row['old_attempt'], 1) and integer(row['run_attempt'], row['old_attempt'] + 1),
            'no_new_attempt')
    require(sha(row['old_head_sha'], evidence.COMMIT) and sha(row['head_sha'], evidence.COMMIT) and
            row['old_head_sha'] != row['head_sha'] == row['tested_sha'] and
            sha(row['old_manifest']) and sha(row['manifest']) and row['old_manifest'] != row['manifest'],
            'invalid_candidate_binding')
    for key in ('required_jobs', 'passed_jobs'):
        names = row[key]
        require(isinstance(names, list) and 0 < len(names) <= 100 and all(evidence.text(n) for n in names)
                and len(set(names)) == len(names), 'invalid_jobs')
    require(set(row['required_jobs']) <= set(row['passed_jobs']), 'required_job_missing')
    require(row['stale_evidence_retained'] is True, 'missing_history')
    evidence.exact(row['rejections'], CANDIDATE_BLOCKS)
    require(all(integer(row['rejections'][k], 1) for k in CANDIDATE_BLOCKS), 'missing_rejection_sample')
    exact_values(row['incorrect_passes'], dict.fromkeys(CANDIDATE_BLOCKS, 0))


def extended_candidate(row, push):
    """Rebuild the exact cross-repository job identity used by Governance."""
    evidence.exact(row, ('members', 'digest', 'job', 'job_id', 'job_state', 'job_origin',
                         'rejections', 'incorrect_passes'))
    members = row['members']
    require(isinstance(members, list) and 2 <= len(members) <= 4, 'wrong_combination_size')
    repos, commits, queue = set(), [], False
    for member in members:
        evidence.exact(member, ('repository_id', 'head_sha', 'tested_sha', 'scope', 'merge_group_sha',
                                'queue_entry_id', 'ci_run_id', 'ci_attempt', 'manifest', 'state'))
        repo, head, tested = (member[k] for k in ('repository_id', 'head_sha', 'tested_sha'))
        require(all(isinstance(v, str) and re.fullmatch('[1-9][0-9]{0,19}', v)
                    for v in (repo, member['ci_run_id'])) and repo not in repos, 'invalid_combination_member')
        require(sha(head, evidence.COMMIT) and sha(tested, evidence.COMMIT) and sha(member['manifest']) and
                integer(member['ci_attempt'], 1) and member['state'] == 'passed', 'missing_member_proof')
        if member['scope'] == 'github_merge_group':
            require(member['merge_group_sha'] == tested != head and
                    isinstance(member['queue_entry_id'], str) and
                    re.fullmatch('[A-Za-z0-9_+/=-]{1,128}', member['queue_entry_id']), 'invalid_queue_proof')
            queue = True
        else:
            require(member['scope'] == 'github_push_head' and tested == head and
                    member['merge_group_sha'] is None and member['queue_entry_id'] is None,
                    'mismatched_member_scope')
        if repo == push['repository_id']:
            require(head == push['head_sha'] and member['manifest'] == push['manifest'], 'wrong_anchor_version')
            # An unchanged combination can be rerun. The job name/digest
            # alone cannot distinguish a stale successful job from this run.
            exact_values(row['job_origin'], dict(repository_id=repo, ci_run_id=member['ci_run_id'],
                                                  ci_attempt=member['ci_attempt'], tested_sha=tested))
        repos.add(repo)
        commits.append((repo, head, tested))
    require(push['repository_id'] in repos and queue, 'missing_anchor_or_merge_group')
    material = ''.join(f'{repo}:{head}:{tested}\n' for repo, head, tested in sorted(commits))
    digest = hashlib.sha256(material.encode('ascii')).hexdigest()
    require(isinstance(row['job_id'], str) and re.fullmatch('[1-9][0-9]{0,19}', row['job_id']) and
            row['digest'] == digest and row['job'] == 'lumo-combination-' + digest and
            row['job_state'] == 'passed', 'wrong_combination_job')
    blocks = ('queue_replaced', 'peer_head_changed', 'peer_missing', 'job_missing')
    evidence.exact(row['rejections'], blocks)
    require(all(integer(row['rejections'][k], 1) for k in blocks), 'missing_combination_rejection')
    exact_values(row['incorrect_passes'], dict.fromkeys(blocks, 0))


def extended_drill(name, details, observed):
    # v2 supplements the original reports. Each field covers one specific
    # fault injection. Missing observations are never interpreted as zero.
    if name == 'thread':
        require(integer(details['distinct_hosts'], 2), 'insufficient_hosts')
        exact_values(details, dict(distinct_hosts=details['distinct_hosts'], connection_lost=True, reconciled=True,
                                   repeated_executions=0, conflicting_terminals=0))
    elif name == 'reply':
        exact_values(details, dict(runtime_claims=1, runtime_consumptions=1, runtime_resumes=1,
                                   stale_attempt_rejected=True, wrong_node_rejected=True, revoked_rejected=True,
                                   duplicate_resumes=0, tool_approvals=0))
    elif name == 'quota':
        exact_values(details, dict(process_replaced=True, waiting_intents_recovered=1, upstream_dispatches=1,
                                   concurrent_takeovers=0, expired_dispatches=0, revoked_dispatches=0,
                                   unknown_effect_replays=0, draft_dispatches=0))
    else:
        extended_candidate(details, observed)


def drill(name, root, digests, span, policy, run_id, traces, version):
    data = read(root / (name + '.json'), digests[name])
    passed(data)
    fields = ('schema_version', 'source', 'run_id', 'name', 'status', 'policy_digest',
              'started_at', 'finished_at', 'observed', 'trace_sha256')
    if version == 'v2':
        require('extended' in data, 'missing_extended_drill', 'not_verified')
        fields += ('extended',)
    evidence.exact(data, fields)
    require(data['schema_version'] == 'lumo-upgrade-drill/' + version and data['source'] == SOURCE and
            data['name'] == name and data['run_id'] == run_id and data['policy_digest'] == evidence.digest(policy),
            'wrong_drill_origin')
    window(data, *span)
    digest = data['trace_sha256']
    require(sha(digest) and digest not in traces and digest not in digests.values(), 'invalid_or_reused_trace')
    read(root / (name + '.trace'), digest, trace=True)
    traces.add(digest)
    observed = data['observed']
    if name == 'thread':
        thread(observed, policy)
    else:
        {'reply': reply, 'quota': quota, 'candidate': candidate}[name](observed)
    if version == 'v2':
        extended_drill(name, data['extended'], observed)


def evaluate(opts, report, now):
    require(opts.policy and opts.root and opts.manifest_sha256, 'missing_inputs', 'not_verified')
    policy = evidence.parse_policy(read(Path(opts.policy)))
    require(all(sha(policy[k], evidence.COMMIT) for k in ('platform_commit', 'upstream_commit')), 'zero_revision')
    root = Path(opts.root)
    require(not root.is_symlink(), 'symlink_forbidden')
    data = read(root / 'manifest.json', opts.manifest_sha256)
    evidence.exact(data, ('schema_version', 'source', 'run_id', 'started_at', 'finished_at', 'reports', *IDENTITY))
    require(data['schema_version'] in ('lumo-upgrade-bundle/v1', 'lumo-upgrade-bundle/v2') and data['source'] == SOURCE and
            evidence.cluster_uid(data['run_id']), 'invalid_bundle_origin')
    version = data['schema_version'].rsplit('/', 1)[1]
    report['bundle_version'] = version
    require(all(data[k] == policy[k] for k in IDENTITY), 'deployment_mismatch')
    span = window(data, now - timedelta(days=policy['max_age_days']), now)
    digests = data['reports']
    require(isinstance(digests, dict) and set(digests) <= set(REPORTS), 'unknown_report')
    require(all(sha(d) for d in digests.values()) and len(set(digests.values())) == len(digests),
            'invalid_report_digest')
    report.update(policy_digest=evidence.digest(policy), manifest_sha256=opts.manifest_sha256,
                  platform_commit=policy['platform_commit'], upstream_commit=policy['upstream_commit'])
    checks, traces = report['checks'], set()
    for name in DRILLS:
        if name in digests:
            checks[name] = inspect(drill, name, root, digests, span, policy, data['run_id'], traces, version)
    if 'project' in digests:
        project_report(root, digests, span, policy, checks)
    require(set(digests) == set(REPORTS), 'incomplete_bundle', 'not_verified')
    require(not opts.require_extended or version == 'v2', 'extended_evidence_required', 'not_verified')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--require-extended', action='store_true', help='Require v2 cross-host, runtime, restart and combined CI drills')
    parser.add_argument('--policy', help='Trusted production evidence policy')
    parser.add_argument('--root', help='Local directory containing manifest.json, reports and traces')
    parser.add_argument('--manifest-sha256', help='Expected manifest SHA-256 from the release channel')
    opts = parser.parse_args(argv)
    if not opts.execute:
        print(json.dumps(dict(status='plan_only', execute_with='--execute', checks=CHECKS, require_extended=opts.require_extended,
                              required=['--policy', '--root', '--manifest-sha256'], reports=REPORTS)))
        return 0
    now = datetime.now(timezone.utc)
    report = dict(schema_version='lumo-upgrade-acceptance/v1', checked_at=now.isoformat(),
                  require_extended=opts.require_extended,
                  evidence_status='operator-reports-not-independently-attested',
                  checks={key: dict(status='not_verified', reason='missing_report') for key in CHECKS})
    report['bundle'] = inspect(evaluate, opts, report, now)
    status = project.check.combined_status([report['bundle'], *report['checks'].values()])
    print(json.dumps(dict(status=status, **report), sort_keys=True))
    return EXIT[status]


if __name__ == '__main__':
    raise SystemExit(main())
