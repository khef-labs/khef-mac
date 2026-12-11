"""Preflight must fail before Docker or existing processes can be touched."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class LauncherPreflight(unittest.TestCase):
    def check_environment(self, interpreter=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            api = root / 'apps/api'
            api.mkdir(parents=True)
            (root / '.python-version').write_text('3.12.16\n')
            if interpreter:
                python = api / '.venv/bin/python3'
                python.parent.mkdir(parents=True)
                python.write_text(interpreter)
                python.chmod(0o755)
            fake_bin = root / 'bin'
            fake_bin.mkdir()
            marker = root / 'docker-called'
            docker = fake_bin / 'docker'
            docker.write_text(f'#!/bin/bash\ntouch "{marker}"\nexit 1\n')
            docker.chmod(0o755)
            result = subprocess.run(
                ['bash', str(ROOT / 'apps/api/scripts/dev-all.sh')],
                cwd=api, env={**os.environ, 'PATH': f'{fake_bin}:/usr/bin:/bin'},
                capture_output=True, text=True, timeout=5,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('npm run python:setup', result.stderr)
            self.assertFalse(marker.exists(), result.stdout + result.stderr)

    def test_missing_venv(self):
        self.check_environment()

    def test_wrong_interpreter(self):
        self.check_environment('#!/bin/bash\nexit 1\n')

    def test_missing_dependencies(self):
        self.check_environment('#!/bin/bash\ncase "$2" in *importlib*) exit 1;; *) exit 0;; esac\n')


if __name__ == '__main__':
    unittest.main()
