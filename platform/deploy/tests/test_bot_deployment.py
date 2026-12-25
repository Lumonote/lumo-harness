#!/usr/bin/env python3
"""Validate optional provider secrets in composed Bot deployments."""
import json
import os
from pathlib import Path
import subprocess
import unittest


DEPLOY = Path(__file__).resolve().parents[1]


class BotDeploymentTests(unittest.TestCase):
    def test_selected_provider_secrets_reach_only_flows_without_alerts_key(self):
        for shape in ('standalone', 'cluster'):
            for provider in ('SLACK_SIGNING_SECRET', 'GITHUB_WEBHOOK_SECRET'):
                with self.subTest(shape=shape, provider=provider):
                    env = {key: value for key, value in os.environ.items()
                           if key in ('PATH', 'HOME', 'TMPDIR', 'DOCKER_CONFIG')}
                    env.update(LUMO_CONTROL_PLANE_TOKEN='bot-config-validation-only',
                               LUMO_BOT_CHANNELS_PATH='/tmp/lumo-provider-channels.json')
                    env[provider] = 'fixture-provider-secret-32-bytes-minimum'
                    command = ['docker', 'compose', '--env-file', '/dev/null']
                    for name in ('shared', 'control-plane.bundle', shape, 'bot'):
                        command.extend(['-f', str(DEPLOY / f'compose.{name}.yml')])
                    result = subprocess.run(command + ['config', '--format', 'json'],
                                            env=env, text=True, capture_output=True, timeout=30)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    services = json.loads(result.stdout)['services']
                    bundle = services['api-bundle']
                    values = bundle['environment']
                    self.assertEqual(values[f'LUMO_BUNDLE_FLOWS_{provider}'], env[provider])
                    self.assertEqual(values['LUMO_BUNDLE_FLOWS_LUMO_BOT_ALERTS_KEY'], '')
                    other = 'GITHUB_WEBHOOK_SECRET' if provider == 'SLACK_SIGNING_SECRET' else 'SLACK_SIGNING_SECRET'
                    self.assertEqual(values[f'LUMO_BUNDLE_FLOWS_{other}'], '')
                    self.assertEqual(values['LUMO_BUNDLE_FLOWS_LUMO_BOT_CHANNELS_FILE'], '/etc/lumo/bot/channels.json')
                    self.assertTrue(any(volume.get('source') == env['LUMO_BOT_CHANNELS_PATH']
                                        and volume.get('target') == '/etc/lumo/bot/channels.json'
                                        and volume.get('read_only') is True
                                        for volume in bundle['volumes']))
                    for name, service in services.items():
                        if name != 'api-bundle':
                            self.assertNotIn(env[provider], service.get('environment', {}).values())


if __name__ == '__main__':
    unittest.main()
