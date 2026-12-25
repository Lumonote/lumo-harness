#!/usr/bin/env python3
"""Validate the runnable single-worker cluster, without starting containers."""
import json
import os
from pathlib import Path
import subprocess
import unittest


DEPLOY = Path(__file__).resolve().parents[1]


class SingleClusterDeploymentTests(unittest.TestCase):
    def test_single_cluster_keeps_execution_and_only_required_dependencies(self):
        env = {key: value for key, value in os.environ.items()
               if key in ('PATH', 'HOME', 'TMPDIR', 'DOCKER_CONFIG')}
        env.update(LUMO_CONTROL_PLANE_TOKEN='single-cluster-config-test',
                   LUMO_IDENTITY_ASSERTION_SECRET='single-cluster-identity-test')
        command = ['docker', 'compose', '--env-file', '/dev/null']
        for name in ['shared', 'control-plane.bundle', 'cluster', 'cluster.single']:
            command.extend(['-f', str(DEPLOY / f'compose.{name}.yml')])
        result = subprocess.run(command + ['config', '--format', 'json'], env=env,
                                text=True, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        services = json.loads(result.stdout)['services']
        self.assertEqual(set(services), {
            'postgres', 'redis', 'minio', 'rocketmq', 'nacos', 'opa', 'tei',
            'api-bundle', 'dsh-web', 'cluster-a-dsh-1',
        })
        for name, service in services.items():
            self.assertTrue(set(service.get('depends_on', {})) <= services.keys(), name)
        api = services['api-bundle']
        self.assertEqual(api['command'][-1], 'platform-cluster')
        self.assertEqual(api['healthcheck']['test'][-1], 'platform-cluster')
        self.assertTrue({'scheduler-0', 'collaborator-0'} <=
                        set(api['networks']['default']['aliases']))
        self.assertEqual(api['environment']['LUMO_BUNDLE_GOVERNANCE_LUMO_DEPLOYMENT_MODE'], 'cluster')
        self.assertEqual(api['environment']['LUMO_BUNDLE_CONNECTOR_GATEWAY_LUMO_VAULT_ADDR'], '')
        self.assertEqual(api['environment']['LUMO_BUNDLE_CONNECTOR_GATEWAY_LUMO_CONNECTOR_OAUTH_ENABLED'], 'false')
        for name in ['dsh-web', 'cluster-a-dsh-1']:
            runtime = services[name]['environment']
            self.assertEqual(runtime['LUMO_DEPLOYMENT_MODE'], 'cluster')
            self.assertEqual(runtime['LUMO_MILVUS_URL'], '')
            self.assertEqual(runtime['LUMO_RERANK_BASE_URL'], '')
            self.assertEqual(runtime['LUMO_EMBEDDING_BASE_URL'], 'http://tei:80')
            self.assertEqual(runtime['LUMO_IDENTITY_ASSERTION_SECRET'], 'single-cluster-identity-test')
        self.assertEqual(services['cluster-a-dsh-1']['environment']['LUMO_ROLE'], 'node')
        self.assertEqual(services['cluster-a-dsh-1']['environment']['LUMO_SUBAGENT_CALLBACK_ALLOWED_ORIGINS'],
                         'http://dsh-web:8092')
        tei = services['tei']
        self.assertIn('--auto-truncate', tei['command'])
        self.assertEqual(tei['environment']['MAX_BATCH_TOKENS'], '1024')
        self.assertEqual(tei['environment']['MAX_CONCURRENT_REQUESTS'], '16')


if __name__ == '__main__':
    unittest.main()
