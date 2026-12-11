"""Ownership and signal checks; mocked processes cannot affect live services."""
import importlib.util
from pathlib import Path
import signal
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('dev_api_processes', ROOT / 'apps/api/scripts/dev-api-processes.py')
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
API = Path('/fixture/khef/apps/api')


def process(pid, command, started='original', parent=1, state='S'):
    return module.Process(pid, parent, started, command, state)


class Ownership(unittest.TestCase):
    def test_unrelated_listener_is_never_signaled(self):
        rows = {100: process(100, 'bash scripts/dev-all.sh'), 200: process(200, 'node other-server.js')}
        with patch.object(module, 'processes', return_value=rows), \
                patch.object(module, 'role', side_effect=lambda p, api: 'launcher' if p.pid == 100 else None), \
                patch.object(module, 'listeners', side_effect=lambda port: {200} if port == 4321 else set()) as inspect, \
                patch.object(module.os, 'kill') as kill:
            with self.assertRaisesRegex(RuntimeError, 'unrelated or unverified'):
                module.retire(API, (4321, 9100), True)
            inspect.assert_called_with(4321)
            kill.assert_not_called()

    def test_no_force_does_not_signal_verified_processes(self):
        rows = {100: process(100, 'bash scripts/dev-all.sh')}
        with patch.object(module, 'processes', return_value=rows), \
                patch.object(module, 'role', return_value='launcher'), \
                patch.object(module, 'listeners', return_value=set()), \
                patch.object(module.os, 'kill') as kill:
            with self.assertRaisesRegex(RuntimeError, '--no-force'):
                module.retire(API, (3201, 9100), False)
            kill.assert_not_called()

    def test_reused_pid_is_not_signaled(self):
        original = process(100, 'python3 embed_server.py')
        reused = process(100, 'python3 embed_server.py', started='replacement')
        with patch.object(module, 'processes', return_value={100: reused}), patch.object(module.os, 'kill') as kill:
            module.send(original, signal.SIGKILL)
            kill.assert_not_called()

    def test_ui_launcher_is_not_an_api_launcher(self):
        with patch.object(module, 'cwd', return_value=API.parent.parent):
            self.assertIsNone(module.role(process(100, 'npm run dev:all'), API))
            self.assertEqual(module.role(process(100, 'npm run dev:api'), API), 'launcher')

    def test_other_checkout_is_not_selected(self):
        with patch.object(module, 'cwd', return_value=Path('/another/khef/apps/api')):
            self.assertIsNone(module.role(process(100, 'bash scripts/dev-all.sh'), API))
            self.assertIsNone(module.role(process(100, 'node src/index.ts'), API))

    def test_api_launched_from_repo_root_is_selected(self):
        with patch.object(module, 'cwd', return_value=API.parent.parent):
            self.assertEqual(module.role(process(100, 'node apps/api/src/index.ts'), API), 'service')

    def test_built_api_is_selected(self):
        with patch.object(module, 'cwd', return_value=API):
            self.assertEqual(module.role(process(100, 'node dist/index.js'), API), 'service')

    def test_mcp_server_is_not_selected(self):
        self.assertIsNone(module.role(process(100, f'node {API}/mcp-server/build/index.js'), API))


if __name__ == '__main__':
    unittest.main()
