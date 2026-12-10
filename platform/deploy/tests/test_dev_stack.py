#!/usr/bin/env python3
"""Exercise the isolated dev-stack wrapper without starting Docker services."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


DEPLOY = Path(__file__).resolve().parents[1]
SCRIPT = DEPLOY / "dev-stack.sh"


class DevStackTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="lumo-dev-stack-")
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.bin = self.directory / "bin"
        self.bin.mkdir()
        self.capture = self.directory / "docker-calls.jsonl"
        fake_docker = self.bin / "docker"
        fake_docker.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "record = {'args': sys.argv[1:], 'project': os.getenv('COMPOSE_PROJECT_NAME'), "
            "'env_file': os.getenv('LUMO_ENV_FILE'), 'console_port': os.getenv('LUMO_CONSOLE_PORT')}\n"
            "with open(os.environ['DEV_STACK_CAPTURE'], 'a', encoding='utf-8') as stream:\n"
            "    stream.write(json.dumps(record) + '\\n')\n",
            encoding="utf-8",
        )
        fake_docker.chmod(0o755)
        self.env = dict(os.environ)
        self.env["PATH"] = f"{self.bin}{os.pathsep}{self.env.get('PATH', '')}"
        self.env["DEV_STACK_CAPTURE"] = str(self.capture)
        self.env["COMPOSE_PROJECT_NAME"] = "lumo-dev-stack-test"
        self.env.pop("LUMO_ENV_FILE", None)
        self.env.pop("LUMO_DEV_ENV_FILE", None)
        self.env.pop("LUMO_COMPOSE_EXTRA_FILES", None)
        self.env.pop("LUMO_MINIO_IMAGE", None)

    def run_stack(self, action, *args, env=None):
        return subprocess.run(
            [str(SCRIPT), action, *args],
            cwd=self.directory,
            env=self.env if env is None else env,
            text=True,
            capture_output=True,
            timeout=20,
            check=False,
        )

    def docker_calls(self):
        if not self.capture.exists():
            return []
        return [json.loads(line) for line in self.capture.read_text().splitlines()]

    def test_up_ps_and_down_share_isolated_project_env_and_compose_overlays(self):
        state = self.directory / "state"
        state.mkdir()
        overlay = self.directory / "extra.yml"
        overlay.write_text("services: {}\n", encoding="utf-8")
        env = dict(self.env, LUMO_ENV_FILE="state/dev.env",
                   LUMO_COMPOSE_EXTRA_FILES=str(overlay))

        for action, args in (("up", ("-d",)), ("ps", ()), ("down", ())):
            result = self.run_stack(action, *args, env=env)
            self.assertEqual(result.returncode, 0, result.stderr)

        credentials = state / "dev.env"
        self.assertTrue(credentials.is_file())
        self.assertEqual(credentials.stat().st_mode & 0o777, 0o600)
        content = credentials.read_text(encoding="utf-8")
        for key in ("LUMO_CONTROL_PLANE_TOKEN", "LUMO_IDENTITY_ASSERTION_SECRET",
                    "LUMO_SUBAGENT_HOST_TOKEN", "LUMO_MINIO_ROOT_PASSWORD"):
            value = next(line.partition("=")[2] for line in content.splitlines()
                         if line.startswith(f"{key}="))
            self.assertGreaterEqual(len(value), 40, key)

        compose_calls = [call for call in self.docker_calls() if call["args"][0] == "compose"]
        up_call = next(call for call in compose_calls if "up" in call["args"])
        ps_call = next(call for call in compose_calls if "ps" in call["args"])
        down_call = next(call for call in compose_calls if "down" in call["args"])
        expected_env = str(credentials.resolve())
        for call in (up_call, ps_call, down_call):
            self.assertEqual(call["project"], "lumo-dev-stack-test")
            self.assertIn(expected_env, call["args"])
            self.assertEqual(call["env_file"], expected_env)
            self.assertIn(str(overlay), call["args"])
        self.assertNotIn("--volumes", down_call["args"])
        self.assertIn("--remove-orphans", up_call["args"])

    def test_down_volumes_is_forwarded_only_when_explicit(self):
        env_file = self.directory / "provided.env"
        env_file.write_text("LUMO_CONTROL_PLANE_TOKEN=test\n", encoding="utf-8")
        env_file.chmod(0o600)
        env = dict(self.env, LUMO_ENV_FILE=str(env_file))

        result = self.run_stack("down", "--volumes", env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        down_call = self.docker_calls()[-1]
        self.assertIn("--volumes", down_call["args"])

    def test_compose_config_renders_isolated_project_and_ports(self):
        env_file = self.directory / "render.env"
        env_file.write_text(
            "LUMO_CONTROL_PLANE_TOKEN=config-test-token\n"
            "LUMO_IDENTITY_ASSERTION_SECRET=config-test-identity\n"
            "LUMO_SUBAGENT_HOST_TOKEN=config-test-subagent\n"
            "LUMO_MINIO_ROOT_PASSWORD=config-test-minio-password\n"
            "LUMO_MINIO_ROOT_USER=lumo-dev\n",
            encoding="utf-8",
        )
        env_file.chmod(0o600)
        # Use the actual Docker CLI for Compose's parser, not the fake command
        # used by the wrapper behavior tests above. `config` does not contact
        # the Docker daemon or start services.
        env = dict(self.env, PATH=os.environ["PATH"], LUMO_ENV_FILE=str(env_file),
                   LUMO_MINIO_IMAGE="minio/minio:RELEASE.2024-01-18T22-51-28Z")
        result = self.run_stack("config", "--format", "json", env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        config = json.loads(result.stdout)
        self.assertEqual(config["name"], "lumo-dev-stack-test")
        published = {
            port["published"]
            for service in config["services"].values()
            for port in service.get("ports", [])
        }
        self.assertTrue(
            {"14173", "19090", "28080", "28092", "25432", "26379", "29000", "29876", "28848"}
            <= published
        )
        all_ports = [
            port["published"]
            for service in config["services"].values()
            for port in service.get("ports", [])
        ]
        self.assertEqual(len(all_ports), len(set(all_ports)), "development host ports must not collide")

    def test_invalid_project_name_fails_before_invoking_docker(self):
        env = dict(self.env, COMPOSE_PROJECT_NAME="Unsafe_Project")
        result = self.run_stack("ps", env=env)
        self.assertEqual(result.returncode, 64)
        self.assertIn("COMPOSE_PROJECT_NAME", result.stderr)
        self.assertEqual(self.docker_calls(), [])


if __name__ == "__main__":
    unittest.main()
