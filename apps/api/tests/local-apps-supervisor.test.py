import json
import importlib.util
import os
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SUPERVISOR = Path(__file__).resolve().parents[1] / "src/services/local-apps-supervisor.py"
spec = importlib.util.spec_from_file_location("local_apps_supervisor", SUPERVISOR)
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


def event(process):
    data = bytearray()
    while not data.endswith(b"\n"):
        ready, _, _ = select.select([process.stdout], [], [], 5)
        if not ready:
            raise AssertionError("supervisor did not respond")
        part = os.read(process.stdout.fileno(), 1)
        if not part:
            raise AssertionError("supervisor closed output")
        data.extend(part)
    return json.loads(data)


def launch(directory, env=None):
    return subprocess.Popen([sys.executable, str(SUPERVISOR), directory], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1, env=env)


class SupervisorTests(unittest.TestCase):
    def track(self, process):
        def close():
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream and not stream.closed:
                    stream.close()
        self.addCleanup(close)
        return process

    def test_parent_disconnect_cleans_child_and_releases_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "sample",
                                         "executable": sys.executable, "args": ["-c", "import time; time.sleep(60)"],
                                         "cwd": directory, "env": dict(os.environ)}) + "\n")
            owner.stdin.flush()
            pid = event(owner)["pid"]
            contender = self.track(launch(directory))
            self.assertEqual(event(contender)["type"], "blocked")
            contender.wait(timeout=5)
            owner.stdin.close()
            self.assertEqual(owner.wait(timeout=5), 0, owner.stderr.read())
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
            replacement = self.track(launch(directory))
            self.assertEqual(event(replacement)["type"], "ready")
            replacement.stdin.close()
            replacement.wait(timeout=5)

    def test_supervisor_sigkill_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "sample",
                                         "executable": sys.executable, "args": ["-c", "import time; time.sleep(60)"],
                                         "cwd": directory, "env": dict(os.environ)}) + "\n")
            owner.stdin.flush()
            pid = event(owner)["pid"]
            try:
                owner.send_signal(signal.SIGKILL)
                owner.wait(timeout=5)
                replacement = self.track(launch(directory))
                self.assertEqual(event(replacement)["reason"], "previous supervisor did not finish cleanup")
                replacement.wait(timeout=5)
            finally:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def test_stop_escalates_when_app_ignores_sigterm(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "stubborn",
                                         "executable": sys.executable,
                                         "args": ["-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"],
                                         "cwd": directory, "env": dict(os.environ)}) + "\n")
            owner.stdin.flush()
            pid = event(owner)["pid"]
            time.sleep(0.2)
            owner.stdin.write(json.dumps({"action": "stop", "requestId": 2, "id": "stubborn"}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["requestId"], 2)
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
            owner.stdin.close()
            self.assertEqual(owner.wait(timeout=5), 0)

    def test_batched_requests_and_missing_executable(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            commands = [
                {"action": "start", "requestId": 1, "id": "missing", "executable": "/no/such/app",
                 "args": [], "cwd": directory, "env": dict(os.environ)},
                {"action": "stop", "requestId": 2, "id": "missing"},
            ]
            owner.stdin.write("".join(json.dumps(c) + "\n" for c in commands))
            owner.stdin.flush()
            self.assertEqual(event(owner)["type"], "error")
            self.assertEqual(event(owner)["requestId"], 2)
            owner.stdin.close()
            self.assertEqual(owner.wait(timeout=5), 0)

    def test_actual_exit_code_is_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "short",
                                         "executable": sys.executable, "args": ["-c", "raise SystemExit(7)"],
                                         "cwd": directory, "env": dict(os.environ)}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["requestId"], 1)
            self.assertEqual(event(owner)["code"], 7)
            owner.stdin.close()
            self.assertEqual(owner.wait(timeout=5), 0)

    def test_shutdown_does_not_process_a_following_start(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            commands = [{"action": "shutdown", "requestId": 1},
                        {"action": "start", "requestId": 2, "id": "late", "executable": sys.executable,
                         "args": ["-c", "raise SystemExit(1)"], "cwd": directory, "env": dict(os.environ)}]
            owner.stdin.write("".join(json.dumps(c) + "\n" for c in commands))
            owner.stdin.flush()
            self.assertEqual(event(owner)["requestId"], 1)
            self.assertEqual(owner.wait(timeout=5), 0)
            self.assertEqual(owner.stdout.read(), "")

    def test_killed_group_leader_keeps_recovery_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "sample",
                                         "executable": sys.executable, "args": ["-c", "import time; time.sleep(60)"],
                                         "cwd": directory, "env": dict(os.environ)}) + "\n")
            owner.stdin.flush()
            pid = event(owner)["pid"]
            try:
                os.kill(pid, signal.SIGKILL)
                self.assertNotEqual(owner.wait(timeout=5), 0)
                replacement = self.track(launch(directory))
                self.assertEqual(event(replacement)["type"], "blocked")
                replacement.wait(timeout=5)
            finally:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def test_noisy_app_does_not_block_stop_when_reader_pauses(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "noisy",
                                         "executable": sys.executable,
                                         "args": ["-c", "import os;\nwhile True: os.write(1, b'x'*4096)"],
                                         "cwd": directory, "env": dict(os.environ)}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["requestId"], 1)
            time.sleep(0.5)
            owner.stdin.write(json.dumps({"action": "stop", "requestId": 2, "id": "noisy"}) + "\n")
            owner.stdin.flush()
            deadline = time.monotonic() + 10
            while True:
                message = event(owner)
                if message.get("requestId") == 2:
                    self.assertEqual(message["type"], "result")
                    break
                self.assertLess(time.monotonic(), deadline)
            owner.stdin.close()
            self.assertEqual(owner.wait(timeout=5), 0)

    def test_invalid_process_listing_keeps_recovery_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            fake_ps = Path(directory) / "ps"
            fake_ps.write_text("#!/bin/sh\nprintf 'not a process listing\\n'\n")
            fake_ps.chmod(0o700)
            env = {**os.environ, "PATH": directory + os.pathsep + os.environ.get("PATH", "")}
            owner = self.track(launch(directory, env))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "sample",
                                         "executable": sys.executable, "args": ["-c", "import time; time.sleep(60)"],
                                         "cwd": directory, "env": env}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["requestId"], 1)
            owner.stdin.write(json.dumps({"action": "stop", "requestId": 2, "id": "sample"}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["type"], "error")
            owner.stdin.close()
            self.assertNotEqual(owner.wait(timeout=5), 0)
            self.assertTrue((Path(directory) / "supervisor.unclean").exists())

    def test_new_supervisor_waits_for_old_supervisor_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "sample", "executable": sys.executable,
                                         "args": ["-c", "import time; time.sleep(60)"], "cwd": directory, "env": dict(os.environ)}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["type"], "result")
            contender = self.track(launch(directory))
            self.assertFalse(select.select([contender.stdout], [], [], 0.3)[0], "contender acquired lock while owner is still alive")
            owner.stdin.close()
            self.assertEqual(owner.wait(timeout=5), 0)
            self.assertEqual(event(contender)["type"], "ready")
            contender.stdin.close()
            self.assertEqual(contender.wait(timeout=5), 0)

    def test_parent_disconnect_during_stalled_handshake_cleans_up(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, "sitecustomize.py").write_text("import sys,time\nif '--app-wrapper' in sys.argv: time.sleep(10)\n")
            env = {**os.environ, "PYTHONPATH": directory}
            owner = self.track(launch(directory, env))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "slow", "executable": sys.executable,
                                         "args": ["-c", "import time; time.sleep(60)"], "cwd": directory, "env": env}) + "\n")
            owner.stdin.flush()
            time.sleep(0.3)
            owner.stdin.close()
            result = owner.wait(timeout=8)
            self.assertEqual((Path(directory) / "supervisor.unclean").exists(), result != 0)

    def test_signal_failure_keeps_recovery_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, "sitecustomize.py").write_text(
                "import os,sys\n"
                "if '--app-wrapper' not in sys.argv:\n"
                " def fail(*args): raise PermissionError('injected signal failure')\n"
                " os.killpg=fail\n"
            )
            env = {**os.environ, "PYTHONPATH": directory}
            owner = self.track(launch(directory, env))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "sample", "executable": sys.executable,
                                         "args": ["-c", "import time; time.sleep(60)"], "cwd": directory, "env": env}) + "\n")
            owner.stdin.flush()
            pid = event(owner)["pid"]
            try:
                owner.stdin.write(json.dumps({"action": "stop", "requestId": 2, "id": "sample"}) + "\n")
                owner.stdin.flush()
                self.assertEqual(event(owner)["type"], "error")
                owner.stdin.close()
                self.assertNotEqual(owner.wait(timeout=5), 0)
                self.assertTrue((Path(directory) / "supervisor.unclean").exists())
            finally:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def test_log_rotation_and_age_retention(self):
        with tempfile.TemporaryDirectory() as directory:
            log_dir = Path(directory) / "logs"
            supervisor.write_log(log_dir, "sample", b"a" * (supervisor.LOG_SIZE * 5 + 12))
            files = sorted(log_dir.iterdir())
            self.assertEqual([file.name for file in files], ["sample.log", "sample.log.1", "sample.log.2", "sample.log.3"])
            self.assertTrue(all(file.stat().st_size <= supervisor.LOG_SIZE for file in files))
            old = log_dir / "sample.log.3"
            os.utime(old, (time.time() - supervisor.LOG_MAX_AGE - 10,) * 2)
            unrelated = log_dir / "other.txt"
            unrelated.write_text("keep")
            supervisor.prune_logs(log_dir)
            self.assertFalse(old.exists())
            self.assertTrue(unrelated.exists())

    def test_capture_disabled_does_not_write_log(self):
        with tempfile.TemporaryDirectory() as directory:
            owner = self.track(launch(directory))
            self.assertEqual(event(owner)["type"], "ready")
            owner.stdin.write(json.dumps({"action": "start", "requestId": 1, "id": "quiet",
                                         "executable": sys.executable,
                                         "args": ["-u", "-c", "import time; print('private'); time.sleep(60)"],
                                         "cwd": directory, "env": dict(os.environ), "capture_logs": False}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["type"], "result")
            time.sleep(0.3)
            owner.stdin.write(json.dumps({"action": "stop", "requestId": 2, "id": "quiet"}) + "\n")
            owner.stdin.flush()
            self.assertEqual(event(owner)["type"], "result")
            owner.stdin.close()
            self.assertEqual(owner.wait(timeout=5), 0)
            self.assertFalse((Path(directory) / "logs" / "quiet.log").exists())


if __name__ == "__main__":
    unittest.main()
