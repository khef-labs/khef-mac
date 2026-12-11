"""Exercise interpreter selection without installing packages or changing the real venv."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parents[1] / 'setup-python.sh'


class PythonSetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='khef-python-setup-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'scripts').mkdir()
        (self.root / 'apps/api').mkdir(parents=True)
        shutil.copyfile(SOURCE, self.root / 'scripts/setup-python.sh')
        self.pin = '.'.join(map(str, sys.version_info[:3]))
        (self.root / '.python-version').write_text(self.pin + '\n')
        (self.root / 'apps/api/requirements.in').write_text('')
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.prefix = self.root / 'pyenv-install'
        (self.prefix / 'bin').mkdir(parents=True)
        self.python = self.root / 'pinned-python'
        self.python.symlink_to(sys.executable)
        self.wrong = self.bin / 'wrong-python'
        self.wrong.write_text('#!/bin/sh\nexit 1\n')
        self.wrong.chmod(0o755)
        self.log = self.root / 'uv.jsonl'
        self.env = {**os.environ, 'PATH': f'{self.bin}:/usr/bin:/bin',
                    'PYENV_PREFIX_PATH': str(self.prefix),
                    'WRONG_PYTHON': str(self.wrong), 'PINNED_PYTHON_PATH': str(self.python),
                    'UV_LOG': str(self.log), 'PYENV_PRESENT': '0',
                    'UV_FOUND': str(self.python), 'UV_MANAGED': str(self.python),
                    'UV_INSTALL_FAIL': '0'}
        self.stub('pyenv', '''
import os, sys
if sys.argv[1] == 'prefix':
    if os.environ['PYENV_PRESENT'] == '1':
        print(os.environ['PYENV_PREFIX_PATH'])
    else:
        sys.exit(1)
elif sys.argv[1] == 'which':
    # Reproduce pyenv's misleading executable lookup for a missing version.
    print(os.environ['WRONG_PYTHON'])
else:
    sys.exit(2)
''')
        self.stub('uv', '''
import json, os, sys
args = sys.argv[1:]
with open(os.environ['UV_LOG'], 'a') as log:
    log.write(json.dumps(args) + '\\n')
if args[:2] == ['python', 'find']:
    value = os.environ['UV_MANAGED' if '--managed-python' in args else 'UV_FOUND']
    if value:
        print(value)
    else:
        sys.exit(1)
elif args[:2] == ['python', 'install']:
    sys.exit(int(os.environ['UV_INSTALL_FAIL']))
elif args[:2] != ['pip', 'compile']:
    sys.exit(2)
''')

    def stub(self, name, source):
        target = self.bin / name
        target.write_text(f'#!{sys.executable}\n' + source)
        target.chmod(0o755)

    def run_setup(self):
        return subprocess.run(['/bin/bash', str(self.root / 'scripts/setup-python.sh'), '--lock'],
                              env=self.env, capture_output=True, text=True, timeout=15)

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def assert_compiled_with(self, result, python):
        self.assertEqual(result.returncode, 0, result.stderr)
        compile_calls = [args for args in self.calls() if args[:2] == ['pip', 'compile']]
        self.assertEqual(len(compile_calls), 1)
        self.assertEqual(compile_calls[0][compile_calls[0].index('--python') + 1], str(python))

    def test_missing_pyenv_version_ignores_system_fallback(self):
        self.assert_compiled_with(self.run_setup(), self.python)

    def test_valid_pyenv_installation_works_without_shims(self):
        self.env['PYENV_PRESENT'] = '1'
        installed = self.prefix / 'bin/python3'
        installed.symlink_to(sys.executable)
        self.assert_compiled_with(self.run_setup(), installed)
        self.assertFalse(any(args[0] == 'python' for args in self.calls()))

    def test_wrong_pyenv_interpreter_falls_through_to_uv(self):
        self.env['PYENV_PRESENT'] = '1'
        (self.prefix / 'bin/python3').symlink_to(self.wrong)
        self.assert_compiled_with(self.run_setup(), self.python)

    def test_uv_wrong_interpreter_is_not_used_if_install_fails(self):
        self.env.update(UV_FOUND=str(self.wrong), UV_INSTALL_FAIL='1')
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('up-to-date uv or pyenv', result.stderr)
        self.assertFalse(any(args[:2] == ['pip', 'compile'] for args in self.calls()))

    def test_missing_interpreters_install_and_resolve_managed_python(self):
        self.env['UV_FOUND'] = ''
        self.assert_compiled_with(self.run_setup(), self.python)
        self.assertIn(['python', 'install', self.pin], self.calls())

    def test_wrong_managed_interpreter_fails_with_actionable_error(self):
        self.env.update(UV_FOUND='', UV_MANAGED=str(self.wrong))
        result = self.run_setup()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f'Could not resolve Python {self.pin}', result.stderr)
        self.assertFalse(any(args[:2] == ['pip', 'compile'] for args in self.calls()))


if __name__ == '__main__':
    unittest.main()
