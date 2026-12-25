"""Render both server shapes without starting containers or using real secrets."""
import json
import os
from pathlib import Path
import subprocess
import unittest


DEPLOY = Path(__file__).resolve().parents[1]


class UpgradeDeployment(unittest.TestCase):
    def test_capacity_and_connector_settings(self):
        for shape in ('standalone', 'cluster'):
            for mode in ('off', 'shadow', 'auto'):
                with self.subTest(shape=shape, mode=mode):
                    env = {key: value for key, value in os.environ.items()
                           if key in ('PATH', 'HOME', 'TMPDIR', 'DOCKER_CONFIG')}
                    env['LUMO_CONTROL_PLANE_TOKEN'] = 'fixture-control-only'
                    secret = ''
                    if mode != 'off':
                        secret = 'fixture-capacity-key-only-for-validation'
                        env.update(LUMO_LLM_CAPACITY_MODE=mode, LUMO_LLM_CAPACITY_SECRET=secret)
                    cmd = ['docker', 'compose', '--env-file', '/dev/null']
                    for name in ('shared', 'control-plane.bundle', shape):
                        cmd.extend(['-f', str(DEPLOY / f'compose.{name}.yml')])
                    result = subprocess.run(cmd + ['config', '--format', 'json'], env=env,
                                            text=True, capture_output=True, timeout=30)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    services = json.loads(result.stdout)['services']
                    values = services['api-bundle']['environment']
                    self.assertEqual(values['LUMO_BUNDLE_GOVERNANCE_LUMO_CONNECTOR_GATEWAY_URL'],
                                     'http://connector-gateway:8082')
                    for target in ('FLOWS', 'LLM_GATEWAY'):
                        prefix = f'LUMO_BUNDLE_{target}_LUMO_LLM_CAPACITY_'
                        self.assertEqual(values[prefix + 'MODE'], mode)
                        self.assertEqual(values[prefix + 'SECRET'], secret)
                    if secret:
                        holders = {(name, key) for name, service in services.items()
                                   for key, value in service.get('environment', {}).items() if value == secret}
                        self.assertEqual(holders, {('api-bundle', f'LUMO_BUNDLE_{target}_LUMO_LLM_CAPACITY_SECRET')
                                                   for target in ('FLOWS', 'LLM_GATEWAY')})
