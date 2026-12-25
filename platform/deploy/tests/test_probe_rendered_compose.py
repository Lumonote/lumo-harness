"""Check probe targets against Compose's merged and interpolated deployment models."""

import json
import os
from pathlib import Path
import subprocess
import sys
import unittest


DEPLOY = Path(__file__).resolve().parents[1]
TARGET_PARSER = DEPLOY / "probe-targets.py"
BASE_FILES = [
    DEPLOY / "compose.shared.yml",
    DEPLOY / "compose.control-plane.bundle.yml",
]


class RenderedProbeComposeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = dict(os.environ)
        cls.env.update({
            "LUMO_CONTROL_PLANE_TOKEN": "render-test-token",
            "LUMO_IDENTITY_ASSERTION_SECRET": "render-test-identity-secret",
            "LUMO_MINIO_ROOT_USER": "lumo-render-test",
            "LUMO_MINIO_ROOT_PASSWORD": "render-test-minio-password",
            "LUMO_VAULT_TOKEN": "render-test-vault-token",
            "LUMO_STANDALONE_API_8080_HOST_PORT": "28080",
        })

    def compose_targets(self, topology):
        files = list(BASE_FILES)
        args = ["docker", "compose", "--project-name", "lumo-probe-render-test"]
        if topology == "compact":
            files += [DEPLOY / "compose.cluster.yml", DEPLOY / "compose.cluster.compact.yml"]
            args += ["--profile", "cluster-compact"]
        elif topology == "full":
            files += [DEPLOY / "compose.cluster.yml"]
            args += ["--profile", "cluster-full"]
        elif topology == "single":
            files += [DEPLOY / "compose.cluster.yml", DEPLOY / "compose.cluster.single.yml"]
        elif topology == "standalone":
            files += [DEPLOY / "compose.standalone.yml"]
        for compose_file in files:
            args += ["-f", str(compose_file)]
        args += ["config", "--format", "json"]
        rendered = subprocess.run(args, text=True, capture_output=True,
                                  env=self.env, check=False, timeout=30)
        self.assertEqual(rendered.returncode, 0, rendered.stderr)
        targets = subprocess.run(
            [sys.executable, str(TARGET_PARSER)], input=rendered.stdout,
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(targets.returncode, 0, targets.stderr)
        return [line.split("\t") for line in targets.stdout.splitlines()]

    def test_rendered_cluster_profiles_have_their_own_host_port_sets(self):
        compact = self.compose_targets("compact")
        full = self.compose_targets("full")
        single = self.compose_targets("single")

        self.assertEqual(len(compact), 14)
        self.assertIn(["scheduler-0", "18083", "8083"], compact)
        self.assertFalse(any(row[1] in {"18096", "18097"} for row in compact))

        self.assertEqual(len(full), 14)
        self.assertIn(["scheduler-0", "18096", "8083"], full)
        self.assertIn(["collaborator-0", "18097", "8081"], full)

        self.assertEqual(len(single), 12)
        self.assertIn(["scheduler-0", "18083", "8083"], single)

    def test_rendered_standalone_uses_override_and_excludes_rocketmq_http(self):
        standalone = self.compose_targets("standalone")
        self.assertEqual(len(standalone), 12)
        self.assertIn(["edge-gateway", "28080", "8080"], standalone)
        self.assertFalse(any(row[0] == "rocketmq" for row in standalone))


if __name__ == "__main__":
    unittest.main()
