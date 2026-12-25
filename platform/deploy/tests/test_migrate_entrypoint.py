import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class MigrationEntrypoint(unittest.TestCase):
    def test_checks_and_records_each_migration_in_the_same_psql_script(self):
        deploy = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as directory:
            stub = Path(directory) / 'psql'
            stub.write_text("""#!/usr/bin/env bash
set -eu
[[ " $* " == *" --single-transaction -f - "* ]]
[[ " $* " != *" -c "* && " $* " != *" -tAc "* ]]
printf '%s\\n' "$*"
cat
""")
            stub.chmod(0o700)
            result = subprocess.run(['bash', str(deploy / 'migrate.sh')], check=True,
                                    env={**os.environ, 'DATABASE_URL': 'isolated-test',
                                         'PATH': directory + os.pathsep + os.environ['PATH']},
                                    text=True, capture_output=True)
            scripts = result.stdout.split('isolated-test ')[2:]
            files = sorted((deploy / 'migrations').glob('*.sql'))
            self.assertEqual(len(files), len(scripts))
            for migration, script in zip(files, scripts):
                self.assertIn('version=' + migration.stem, script)
                self.assertIn('migration=' + str(migration), script)
                steps = ['pg_advisory_xact_lock', "version = :'version'", r'\gset',
                         r'\if :pending', r'\i :migration', "VALUES (:'version')", r'\endif']
                indices = [script.index(step) for step in steps]
                self.assertEqual(indices, sorted(indices))
