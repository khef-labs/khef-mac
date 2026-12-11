"""Retire this checkout's API processes before starting a new launcher."""
import argparse
import fcntl
from dataclasses import dataclass
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import time


@dataclass(frozen=True)
class Process:
    pid: int
    parent: int
    started: str
    command: str
    state: str


def processes():
    result = subprocess.run(
        ['ps', '-axo', 'pid=,ppid=,stat=,lstart=,command='],
        check=True, capture_output=True, text=True, timeout=5,
    )
    rows = {}
    for line in result.stdout.splitlines():
        fields = line.split(None, 8)
        if len(fields) == 9:
            pid, parent, state = fields[:3]
            rows[int(pid)] = Process(int(pid), int(parent), ' '.join(fields[3:8]), fields[8], state)
    return rows


def cwd(pid):
    try:
        if sys.platform.startswith('linux'):
            return Path(f'/proc/{pid}/cwd').resolve(strict=True)
        result = subprocess.run(
            ['lsof', '-a', '-p', str(pid), '-d', 'cwd', '-Fn'],
            capture_output=True, text=True, timeout=3,
        )
        return next((Path(line[1:]).resolve() for line in result.stdout.splitlines() if line.startswith('n')), None)
    except (OSError, subprocess.TimeoutExpired):
        return None


def role(process, api):
    try:
        args = shlex.split(process.command)
    except ValueError:
        return None
    if not args or not any(key in process.command for key in (
        'dev-all.sh', 'dev:api', 'dev:all', 'src/index.ts', 'dist/index.js', 'embed_server.py',
    )):
        return None
    directory = cwd(process.pid)
    if directory is None:
        return None
    executable = Path(args[0]).name
    if executable in ('bash', 'sh') and len(args) > 1 and (directory / args[1]).resolve() == api / 'scripts/dev-all.sh':
        return 'launcher'
    if process.command.strip() in ('npm run dev:all', 'npm run dev:api'):
        if directory == api or (directory == api.parent.parent and process.command.strip() == 'npm run dev:api'):
            return 'launcher'
    if not executable.lower().startswith(('node', 'python', 'tsx')):
        return None
    entries = {api / 'src/index.ts', api / 'dist/index.js'}
    if any(arg.endswith(('src/index.ts', 'dist/index.js')) and
           (directory / arg).resolve() in entries for arg in args[1:]):
        return 'watcher' if 'watch' in args else 'service'
    if executable.startswith('python') and len(args) > 1 and (directory / args[1]).resolve() == api / 'src/services/vector/embed_server.py':
        return 'service'
    return None


def listeners(port):
    result = subprocess.run(
        ['lsof', '-nP', '-t', f'-iTCP:{port}', '-sTCP:LISTEN'],
        capture_output=True, text=True, timeout=5,
    )
    if result.returncode not in (0, 1):
        raise RuntimeError(f'Cannot inspect listeners on port {port}: {result.stderr.strip()}')
    return {int(line) for line in result.stdout.splitlines() if line.isdigit()}


def same_process(original):
    current = processes().get(original.pid)
    return current is not None and not current.state.startswith('Z') and (
        current.started, current.command) == (original.started, original.command)


def send(original, sig):
    if same_process(original):
        try:
            os.kill(original.pid, sig)
        except ProcessLookupError:
            pass


def retire(api, ports, force):
    snapshot = processes()
    excluded = set()
    pid = os.getpid()
    while pid in snapshot and pid not in excluded:
        excluded.add(pid)
        pid = snapshot[pid].parent
    managed = {}
    for pid, process in snapshot.items():
        if pid not in excluded and not process.state.startswith('Z'):
            kind = role(process, api)
            if kind:
                managed[pid] = kind
    controllers = {pid for pid, kind in managed.items() if kind != 'service'}
    # Direct children cover an in-progress build and a watcher's API child.
    for pid, process in snapshot.items():
        if process.parent in controllers and pid not in excluded:
            managed.setdefault(pid, 'service')
    for port in ports:
        unknown = listeners(port) - managed.keys()
        if unknown:
            for pid in sorted(unknown):
                description = snapshot[pid].command if pid in snapshot else 'process changed during inspection'
                print(f'[dev:all] port {port} belongs to unverified PID {pid}: {description}', file=sys.stderr)
            raise RuntimeError('Refusing to kill an unrelated or unverified listener; stop it or change the configured port.')
    if not managed:
        return
    print('[dev:all] Existing Khef API processes (including background launches):', flush=True)
    for pid in sorted(managed):
        print(f'  {pid}: {snapshot[pid].command}', flush=True)
    if not force:
        raise RuntimeError('--no-force leaves these processes running. Re-run without --no-force to replace them.')
    paused = []
    try:
        for pid in controllers:
            send(snapshot[pid], signal.SIGSTOP)
            paused.append(snapshot[pid])
        services = [snapshot[pid] for pid, kind in managed.items() if kind == 'service']
        for process in services:
            send(process, signal.SIGTERM)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and any(same_process(p) for p in services):
            time.sleep(0.1)
        for process in services:
            send(process, signal.SIGKILL)
        for process in paused:
            send(process, signal.SIGKILL)
        paused.clear()
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if not any(same_process(snapshot[pid]) for pid in managed):
                break
            time.sleep(0.1)
        if any(same_process(snapshot[pid]) for pid in managed) or any(listeners(port) for port in ports):
            raise RuntimeError('Existing processes or listeners did not stop; refusing to start competing servers.')
        print('[dev:all] Previous Khef API processes stopped.', flush=True)
    finally:
        # An inspection/signal failure must not leave a live controller suspended.
        for process in paused:
            send(process, signal.SIGCONT)


def terminate(signum, frame):
    raise SystemExit(128 + signum)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, terminate)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--api-dir', type=Path, required=True)
    parser.add_argument('--api-port', type=int, required=True)
    parser.add_argument('--force', action='store_true')
    args = parser.parse_args()
    try:
        api = args.api_dir.resolve()
        with (api / '.venv/.dev-api-start.lock').open('a') as startup_lock:
            try:
                fcntl.flock(startup_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError('Another launcher is already checking/stopping API processes; retry after it finishes.')
            retire(api, (args.api_port, 9100), args.force)
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f'[dev:all] {error}', file=sys.stderr)
        raise SystemExit(1)
