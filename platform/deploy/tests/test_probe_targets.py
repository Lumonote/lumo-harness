"""Validate probe targets from Docker Compose's rendered JSON model."""

import json
from pathlib import Path
import subprocess
import sys
import unittest


DEPLOY = Path(__file__).resolve().parents[1]
PARSER = DEPLOY / "probe-targets.py"


class ProbeTargetTests(unittest.TestCase):
    def parse(self, model):
        return subprocess.run(
            [sys.executable, str(PARSER)],
            input=json.dumps(model),
            text=True,
            capture_output=True,
            check=False,
        )

    def test_uses_declared_targets_and_resolved_published_ports(self):
        result = self.parse({
            "services": {
                "api-bundle": {
                    "labels": {
                        "lumo.probe.targets": "edge-gateway:8080,scheduler-0:8083"
                    },
                    "ports": [
                        {"target": 8080, "published": "28080", "protocol": "tcp"},
                        {"target": 8083, "published": "28083", "protocol": "tcp"},
                    ],
                },
                "rocketmq": {
                    "labels": {},
                    "ports": [
                        {"target": 8081, "published": "20881", "protocol": "tcp"}
                    ],
                },
            }
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.splitlines(),
            ["edge-gateway\t28080\t8080", "scheduler-0\t28083\t8083"],
        )

    def test_missing_or_dynamic_published_port_is_reported_as_undecidable(self):
        result = self.parse({
            "services": {
                "api-bundle": {
                    "labels": {"lumo.probe.targets": "edge-gateway:8080,scheduler-0:8083"},
                    "ports": [
                        {"target": 8080, "published": "28080", "protocol": "tcp"},
                        {"target": 8083, "protocol": "tcp"},
                    ],
                }
            }
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.splitlines(),
            ["edge-gateway\t28080\t8080", "scheduler-0\t\t8083"],
        )

    def test_malformed_probe_declaration_fails_closed(self):
        result = self.parse({
            "services": {
                "api-bundle": {
                    "labels": {"lumo.probe.targets": "edge-gateway:not-a-port"},
                    "ports": [],
                }
            }
        })
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid probe target", result.stderr)


if __name__ == "__main__":
    unittest.main()
