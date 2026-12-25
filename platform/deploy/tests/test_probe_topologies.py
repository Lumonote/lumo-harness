"""Pin probe coverage for every supported server topology."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


DEPLOY = Path(__file__).resolve().parents[1]
LIBRARY = DEPLOY / "lib" / "probes.sh"
SHARED = [DEPLOY / "compose.shared.yml", DEPLOY / "compose.control-plane.bundle.yml"]


class ProbeTopologyTests(unittest.TestCase):
    def derive(self, topology, profile=""):
        if topology == "standalone":
            files = SHARED + [DEPLOY / "compose.standalone.yml"]
        elif topology == "single":
            files = SHARED + [DEPLOY / "compose.cluster.yml", DEPLOY / "compose.cluster.single.yml"]
        elif topology == "compact":
            files = SHARED + [DEPLOY / "compose.cluster.yml", DEPLOY / "compose.cluster.compact.yml"]
        else:
            files = SHARED + [DEPLOY / "compose.cluster.yml"]
        env = dict(os.environ, LUMO_PROBE_PROFILES=profile)
        return subprocess.run(
            ["bash", "-c", 'source "$1"; shift; derive_probe_targets "$@"', "_",
             str(LIBRARY), *(str(path) for path in files)],
            text=True,
            capture_output=True,
            env=env,
            check=False,
        )

    def test_compact_filters_full_only_published_probe_ports(self):
        result = self.derive("compact", "cluster-compact")
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = result.stdout.splitlines()
        self.assertEqual(len(rows), 14)
        self.assertIn("scheduler-0\t18083\t8083", rows)
        self.assertNotIn("scheduler-0\t18096\t8083", rows)
        self.assertNotIn("collaborator-0\t18097\t8081", rows)

    def test_full_selects_independent_scheduler_and_collaborator(self):
        result = self.derive("full", "cluster-full")
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = result.stdout.splitlines()
        self.assertEqual(len(rows), 14)
        self.assertIn("scheduler-0\t18096\t8083", rows)
        self.assertIn("collaborator-0\t18097\t8081", rows)

    def test_single_and_standalone_declare_all_bundle_http_probes(self):
        for topology, profile in (("single", "cluster-single"), ("standalone", "")):
            with self.subTest(topology=topology):
                result = self.derive(topology, profile)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(len(result.stdout.splitlines()), 12)

    def test_static_parser_accepts_probe_labels_after_ports(self):
        with tempfile.TemporaryDirectory(prefix="lumo-probe-order-") as directory:
            compose_file = Path(directory) / "compose.yml"
            compose_file.write_text(
                'services:\n'
                '  edge-gateway:\n'
                '    ports: ["28123:8080"]\n'
                '    labels:\n'
                '      lumo.probe.targets: "edge-gateway:8080"\n',
                encoding="utf-8",
            )
            result = subprocess.run(
                ["bash", "-c", 'source "$1"; derive_probe_targets "$2"', "_",
                 str(LIBRARY), str(compose_file)],
                text=True,
                capture_output=True,
                check=False,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "edge-gateway\t28123\t8080")


if __name__ == "__main__":
    unittest.main()
