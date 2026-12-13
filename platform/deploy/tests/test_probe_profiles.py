"""Keep probe profile selection aligned with the cluster topology selector."""

from pathlib import Path
import subprocess
import unittest


DEPLOY = Path(__file__).resolve().parents[1]
LIBRARY = DEPLOY / "lib" / "probe-profiles.sh"


class ProbeProfileTests(unittest.TestCase):
    def test_topology_maps_to_the_compose_profile_used_by_both_probe_runners(self):
        result = subprocess.run(
            ["bash", "-c", 'source "$1"; for topology in compact full single; do '
             'printf "%s=%s\\n" "$topology" "$(cluster_probe_profile "$topology")"; done',
             "_", str(LIBRARY)],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.splitlines(),
            ["compact=cluster-compact", "full=cluster-full", "single=cluster-single"],
        )

    def test_both_probe_runners_use_the_shared_profile_mapping(self):
        for script in (DEPLOY / "smoke-cluster.sh", DEPLOY / "probes-cluster.sh"):
            with self.subTest(script=script.name):
                content = script.read_text(encoding="utf-8")
                self.assertIn('source "$script_dir/lib/probe-profiles.sh"', content)
                self.assertIn('cluster_probe_profile "$cluster_topology"', content)


if __name__ == "__main__":
    unittest.main()
