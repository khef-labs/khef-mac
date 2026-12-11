"""Exercise the launcher with fake services; never touch the development API."""
import os
import json
from pathlib import Path
import signal
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]


class LauncherLifecycle(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.api = self.root / 'apps/api'
        self.api.mkdir(parents=True)
        (self.root / '.python-version').write_text('3.12.16\n')
        self.lock = self.root / 'launcher.lock'
        source = (ROOT / 'apps/api/scripts/dev-all.sh').read_text()
        (self.api / 'scripts').mkdir()
        self.script = self.api / 'scripts/dev-all.sh'
        shutil.copy(ROOT / 'apps/api/scripts/dev-api-processes.py', self.api / 'scripts')
        self.script.write_text(source.replace('/tmp/khef-dev-all.lock', str(self.lock)))
        self.events = self.root / 'events'
        self.service = self.root / 'service.py'
        self.service.write_text('import os, sys, time\nwith open(sys.argv[1], "a") as f: f.write(sys.argv[2]+" "+str(os.getpid())+"\\n")\nwhile True: time.sleep(1)\n')
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.executable(self.bin / 'docker', '#!/bin/bash\necho khef\n')
        self.executable(self.bin / 'npm', '#!/bin/bash\nexit 0\n')
        self.executable(self.bin / 'lsof', f'#!/bin/bash\nif [[ "$*" == *"-d cwd"* ]]; then exec "{shutil.which("lsof")}" "$@"; fi\nexit 1\n')
        command = f'exec "{sys.executable}" "{self.service}" "{self.events}"'
        self.executable(self.bin / 'tsx', '#!/bin/bash\n' + command + ' api\n')
        python = self.api / '.venv/bin/python3'
        python.parent.mkdir(parents=True)
        self.executable(python, '#!/bin/bash\nif [[ "$1" == -c ]]; then exit 0; fi\n'
                        + f'if [[ "$1" == *dev-api-processes.py ]]; then exec "{sys.executable}" "$@"; fi\n'
                        + command + ' embed\n')
        self.processes = []
        self.logs = []

    def executable(self, path, content):
        path.write_text(content)
        path.chmod(0o755)

    def tearDown(self):
        for process in self.processes:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=5)
        for log in self.logs:
            log.close()
        self.temp.cleanup()

    def start(self, *args):
        log = (self.root / f'launch-{len(self.processes)}.log').open('w+')
        self.logs.append(log)
        process = subprocess.Popen(
            ['bash', str(self.script), *args], cwd=self.api,
            env={**os.environ, 'PATH': f'{self.bin}:/usr/bin:/bin'},
            stdout=log, stderr=log, start_new_session=True,
        )
        self.processes.append(process)
        return process

    def wait_events(self, count):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if self.events.exists() and len(self.events.read_text().splitlines()) >= count:
                return
            time.sleep(0.05)
        for log in self.logs:
            log.seek(0)
            print(log.read())
        self.fail(f'Expected {count} service starts')

    def test_term_exits_without_respawning(self):
        process = self.start()
        self.wait_events(2)
        process.terminate()
        process.wait(timeout=3)
        time.sleep(0.7)
        self.assertEqual(len(self.events.read_text().splitlines()), 2)
        self.assertFalse(self.lock.exists())

    def test_cleanup_preserves_new_owner_lock(self):
        process = self.start()
        self.wait_events(2)
        self.lock.write_text('999999\n')
        process.terminate()
        process.wait(timeout=3)
        self.assertEqual(self.lock.read_text(), '999999\n')

    def test_force_replacement_retires_previous_launcher(self):
        first = self.start()
        self.wait_events(2)
        second = self.start()
        first.wait(timeout=8)
        self.wait_events(4)
        time.sleep(0.7)
        self.assertIsNone(second.poll())
        self.assertEqual(self.lock.read_text().strip(), str(second.pid))
        self.assertEqual(len(self.events.read_text().splitlines()), 4)

    def test_missing_lock_still_retires_hidden_launcher(self):
        first = self.start()
        self.wait_events(2)
        self.lock.unlink()
        second = self.start()
        first.wait(timeout=8)
        self.wait_events(4)
        self.assertIsNone(second.poll())
        self.assertEqual(self.lock.read_text().strip(), str(second.pid))

    def test_no_force_preserves_hidden_launcher(self):
        first = self.start()
        self.wait_events(2)
        self.lock.unlink()
        second = self.start('--no-force')
        self.assertEqual(second.wait(timeout=5), 1)
        self.assertIsNone(first.poll())
        self.assertEqual(len(self.events.read_text().splitlines()), 2)

    def test_orphaned_embedding_process_is_found_without_lock(self):
        script = self.api / 'src/services/vector/embed_server.py'
        script.parent.mkdir(parents=True)
        script.write_text(self.service.read_text())
        orphan = subprocess.Popen(
            [sys.executable, str(script), str(self.events), 'orphan'],
            cwd=self.api, start_new_session=True,
        )
        self.processes.append(orphan)
        self.wait_events(1)
        launcher = self.start()
        orphan.wait(timeout=8)
        self.wait_events(3)
        self.assertIsNone(launcher.poll())

    def test_real_unrelated_listener_is_preserved(self):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            listener.listen()
            port = listener.getsockname()[1]
            result = subprocess.run(
                [sys.executable, str(ROOT / 'apps/api/scripts/dev-api-processes.py'),
                 '--api-dir', str(self.api), '--api-port', str(port), '--force'],
                capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn('unverified PID', result.stderr)
            with socket.create_connection(('127.0.0.1', port), timeout=1):
                pass

    def test_npm_dev_api_forwards_no_force(self):
        command = json.loads((ROOT / 'package.json').read_text())['scripts']['dev:api']
        (self.root / 'package.json').write_text(json.dumps({'scripts': {'dev:api': command}}))
        (self.api / 'package.json').write_text(json.dumps({'scripts': {'dev:all': 'node record.cjs'}}))
        (self.api / 'record.cjs').write_text("require('fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)))")
        subprocess.run(
            [shutil.which('npm'), 'run', 'dev:api', '--', '--no-force'],
            cwd=self.root, check=True, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(json.loads((self.api / 'args.json').read_text()), ['--no-force'])

    def test_port_conflict_stops_instead_of_respawning(self):
        self.executable(
            self.api / '.venv/bin/python3',
            ('#!/bin/bash\nif [[ "$1" == -c ]]; then exit 0; fi\n'
             + f'if [[ "$1" == *dev-api-processes.py ]]; then exec "{sys.executable}" "$@"; fi\n'
             + 'exit 78\n'),
        )
        process = self.start()
        self.assertEqual(process.wait(timeout=5), 78)
        self.logs[0].seek(0)
        output = self.logs[0].read()
        self.assertIn('embedding port conflict', output)
        self.assertNotIn(') exited; respawning', output)
        self.assertFalse(self.lock.exists())


if __name__ == '__main__':
    unittest.main()
