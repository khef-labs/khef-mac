#!/usr/bin/env python3
"""Own process groups for the local-apps API; fail closed after uncertain cleanup."""
import fcntl
from collections import deque
import json
import os
import re
import select
import selectors
import signal
import subprocess
import sys
import time
from pathlib import Path

LOG_SIZE = 1024 * 1024
LOG_BACKUPS = 3
LOG_MAX_AGE = 7 * 24 * 60 * 60


def prune_logs(log_dir, now=None):
    if not log_dir.exists():
        return
    cutoff = (time.time() if now is None else now) - LOG_MAX_AGE
    for file in log_dir.iterdir():
        if re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*\.log(?:\.[1-3])?", file.name):
            try:
                if file.stat().st_mtime < cutoff:
                    file.unlink()
            except FileNotFoundError:
                pass


def write_log(log_dir, app_id, data):
    log_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    current = log_dir / f"{app_id}.log"
    while data:
        try:
            size = current.stat().st_size
        except FileNotFoundError:
            size = 0
        if size >= LOG_SIZE:
            oldest = log_dir / f"{app_id}.log.{LOG_BACKUPS}"
            oldest.unlink(missing_ok=True)
            for index in range(LOG_BACKUPS - 1, 0, -1):
                source = log_dir / f"{app_id}.log.{index}"
                if source.exists():
                    os.replace(source, log_dir / f"{app_id}.log.{index + 1}")
            os.replace(current, log_dir / f"{app_id}.log.1")
            size = 0
        chunk, data = data[:LOG_SIZE - size], data[LOG_SIZE - size:]
        fd = os.open(current, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "ab") as out:
            out.write(chunk)


outgoing = deque()


def flush_output():
    while outgoing:
        try:
            written = os.write(sys.stdout.fileno(), outgoing[0][0])
        except BlockingIOError:
            return
        if written != len(outgoing[0][0]):
            raise RuntimeError("partial supervisor response")
        outgoing.popleft()


def emit(event):
    # Complete small frames are atomic. Logs are dropped under backpressure;
    # essential responses remain queued without blocking the event loop.
    payload = (json.dumps(event, ensure_ascii=False) + "\n").encode()
    if len(payload) > os.fpathconf(sys.stdout.fileno(), "PC_PIPE_BUF"):
        if "message" in event and len(str(event["message"])) > 32:
            event = {**event, "message": str(event["message"])[:32] + "…"}
            return emit(event)
        raise RuntimeError("supervisor response exceeds atomic pipe limit")
    if len(outgoing) >= 256:
        if event.get("type") == "log":
            return
        for queued in outgoing:
            if queued[1]:
                outgoing.remove(queued)
                break
        else:
            raise RuntimeError("supervisor response queue is full")
    outgoing.append((payload, event.get("type") == "log"))
    flush_output()


def wrapper():
    control = int(sys.argv[2])
    signal.signal(signal.SIGTERM, signal.SIG_IGN)

    def reset_signals():
        signal.signal(signal.SIGTERM, signal.SIG_DFL)

    try:
        app = subprocess.Popen(sys.argv[3:], preexec_fn=reset_signals)
        os.write(control, b'{"type":"ready"}\n')
    except OSError as error:
        os.write(control, (json.dumps({"type": "launch-error", "message": str(error)}) + "\n").encode())
    else:
        code = app.wait()
        os.write(control, (json.dumps({"type": "app-exit", "code": code}) + "\n").encode())
    # The parent must clean the entire group while this leader still reserves
    # its group ID. Even a failed exec keeps the leader alive until cleanup.
    while True:
        time.sleep(1)


def main():
    os.set_blocking(sys.stdout.fileno(), False)
    directory = Path(sys.argv[1])
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = open(directory / "supervisor.lock", "a+")
    deadline = time.monotonic() + 4
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                emit({"type": "blocked", "reason": "supervisor is already active"})
                return 2
            # No commands are sent until ready; EOF means the API went away.
            readable, _, _ = select.select([sys.stdin], [], [], 0.1)
            if readable and not os.read(sys.stdin.fileno(), 1):
                return 1
    marker = directory / "supervisor.unclean"
    try:
        marker_fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        emit({"type": "blocked", "reason": "previous supervisor did not finish cleanup"})
        return 2
    with os.fdopen(marker_fd, "w") as out:
        out.write(str(os.getpid()))
        out.flush()
        os.fsync(out.fileno())
    dir_fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)

    children = {}
    log_dir = directory / "logs"
    try:
        prune_logs(log_dir)
    except OSError:
        pass
    next_prune = time.monotonic() + 3600
    selector = selectors.DefaultSelector()
    selector.register(sys.stdin.fileno(), selectors.EVENT_READ, ("commands", None))
    commands_registered = True
    command_buffer = b""
    shutdown_requested = False
    unsafe = False

    def request_shutdown(_signal=None, _frame=None):
        nonlocal shutdown_requested
        shutdown_requested = True

    def capture_output(app_id, entry, data):
        if not entry["capture_logs"]:
            return
        try:
            write_log(log_dir, app_id, data)
        except OSError as error:
            if not entry["log_error"]:
                entry["log_error"] = True
                emit({"type": "log-error", "id": app_id, "message": str(error)})

    def terminate(app_id):
        nonlocal unsafe
        entry = children[app_id]
        child = entry["child"]
        # An unexpectedly dead leader may have left descendants behind. Its
        # former group ID cannot safely be signalled after it has been reaped.
        if child.poll() is not None:
            unsafe = True
            raise RuntimeError("app group leader exited unexpectedly; recovery required")
        try:
            os.killpg(child.pid, signal.SIGTERM)
            time.sleep(0.5)
            os.killpg(child.pid, signal.SIGKILL)
            # Keep the leader unreaped while checking its group, so its ID
            # cannot be reused. Zombies are dead and no longer execute.
            deadline = time.monotonic() + 3
            while True:
                listing = subprocess.run(["ps", "-axo", "pid=,pgid=,stat="], check=True,
                                         capture_output=True, text=True, timeout=2)
                members = [line.split() for line in listing.stdout.splitlines()]
                if not members or any(len(parts) != 3 or not parts[0].isdigit() or not parts[1].isdigit()
                                      or not parts[2] for parts in members):
                    raise RuntimeError("could not parse process group listing")
                leader = [parts for parts in members if parts[0] == str(child.pid) and parts[1] == str(child.pid)]
                live = [parts for parts in members if parts[1] == str(child.pid) and not parts[2].startswith("Z")]
                if len(leader) == 1 and leader[0][2].startswith("Z") and not live:
                    break
                if time.monotonic() >= deadline:
                    raise RuntimeError("app group still has live processes after SIGKILL")
                time.sleep(0.05)
            child.wait(timeout=5)
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            unsafe = True
            raise RuntimeError("could not verify app cleanup: " + str(error)) from error
        for file in (child.stdout, child.stderr):
            os.set_blocking(file.fileno(), False)
            while True:
                try:
                    data = os.read(file.fileno(), 4096)
                except BlockingIOError:
                    break
                if not data:
                    break
                capture_output(app_id, entry, data)
        for file in (entry["control"], child.stdout, child.stderr):
            try:
                selector.unregister(file)
            except (KeyError, ValueError):
                pass
            file.close()
        del children[app_id]

    def start(command):
        app_id = command["id"]
        if not isinstance(app_id, str) or len(app_id) > 64 or not app_id.isascii() or not app_id.replace("-", "").isalnum():
            raise ValueError("invalid app ID")
        if unsafe:
            raise RuntimeError("supervisor requires recovery")
        if app_id in children:
            raise ValueError("app is already running")
        read_fd, write_fd = os.pipe()
        try:
            child = subprocess.Popen(
                [sys.executable, __file__, "--app-wrapper", str(write_fd), command["executable"], *command["args"]],
                cwd=command["cwd"], env=command["env"], pass_fds=(write_fd,),
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
            )
        finally:
            os.close(write_fd)
        control = os.fdopen(read_fd, "rb", buffering=0)
        children[app_id] = {"child": child, "control": control, "control_buffer": b"", "capture_logs": command.get("capture_logs", True), "log_error": False}
        # Bounded handshake, with the child tracked before waiting. On timeout
        # cleanup is attempted before returning an error.
        ready, _, _ = select.select([control], [], [], 3)
        if not ready:
            terminate(app_id)
            raise RuntimeError("app startup timed out")
        raw = os.read(control.fileno(), 4096)
        if not raw or b"\n" not in raw:
            terminate(app_id)
            raise RuntimeError("app wrapper failed to initialize")
        line, remainder = raw.split(b"\n", 1)
        event = json.loads(line)
        if event.get("type") != "ready":
            terminate(app_id)
            raise RuntimeError(event.get("message", "app failed to start"))
        children[app_id]["control_buffer"] = remainder
        selector.register(control, selectors.EVENT_READ, ("control", app_id))
        selector.register(child.stdout, selectors.EVENT_READ, ("stdout", app_id))
        selector.register(child.stderr, selectors.EVENT_READ, ("stderr", app_id))
        return child.pid

    signal.signal(signal.SIGTERM, request_shutdown)
    signal.signal(signal.SIGINT, request_shutdown)
    emit({"type": "ready"})
    try:
        while not shutdown_requested:
            if time.monotonic() >= next_prune:
                try:
                    prune_logs(log_dir)
                except OSError:
                    pass
                next_prune = time.monotonic() + 3600
            flush_output()
            essential_count = sum(not is_log for _, is_log in outgoing)
            if essential_count >= 128 and commands_registered:
                selector.unregister(sys.stdin.fileno())
                commands_registered = False
            elif essential_count < 128 and not commands_registered:
                selector.register(sys.stdin.fileno(), selectors.EVENT_READ, ("commands", None))
                commands_registered = True
            for app_id, entry in list(children.items()):
                if entry["child"].poll() is not None:
                    unsafe = True
                    shutdown_requested = True
                    emit({"type": "fatal", "message": "app group leader exited unexpectedly; recovery required"})
                    break
                if b"\n" in entry["control_buffer"]:
                    line, entry["control_buffer"] = entry["control_buffer"].split(b"\n", 1)
                    event = json.loads(line)
                    if event.get("type") == "app-exit":
                        terminate(app_id)
                        emit({"type": "exit", "id": app_id, "code": event["code"]})
            for key, _ in selector.select(timeout=0.1):
                kind, app_id = key.data
                # Bound the number of complete commands accepted per read so
                # queued essential responses cannot overrun their reserve.
                data = os.read(key.fd, 512 if kind == "commands" else 4096)
                if kind == "commands":
                    if not data:
                        shutdown_requested = True
                        break
                    command_buffer += data
                    while b"\n" in command_buffer:
                        if shutdown_requested:
                            break
                        line, command_buffer = command_buffer.split(b"\n", 1)
                        request_id = None
                        try:
                            command = json.loads(line)
                            request_id = command.get("requestId")
                            action = command.get("action")
                            if action == "start":
                                emit({"type": "result", "requestId": request_id, "pid": start(command)})
                            elif action == "set-desired":
                                desired = command["desired"]
                                if not isinstance(desired, dict) or not all(isinstance(k, str) and isinstance(v, bool) for k, v in desired.items()):
                                    raise ValueError("invalid desired state")
                                temp = directory / ("desired." + str(os.getpid()) + ".tmp")
                                with open(temp, "w") as state_file:
                                    os.chmod(temp, 0o600)
                                    json.dump(desired, state_file)
                                    state_file.flush()
                                    os.fsync(state_file.fileno())
                                os.replace(temp, directory / "desired.json")
                                state_dir = os.open(directory, os.O_RDONLY)
                                try:
                                    os.fsync(state_dir)
                                finally:
                                    os.close(state_dir)
                                emit({"type": "result", "requestId": request_id})
                            elif action == "stop":
                                if command["id"] in children:
                                    terminate(command["id"])
                                emit({"type": "result", "requestId": request_id})
                            elif action == "shutdown":
                                shutdown_requested = True
                                emit({"type": "result", "requestId": request_id})
                                break
                            else:
                                raise ValueError("unknown action")
                        except (KeyError, OSError, ValueError, TypeError, RuntimeError) as error:
                            emit({"type": "error", "requestId": request_id, "message": str(error)})
                elif app_id in children and kind == "control":
                    entry = children[app_id]
                    entry["control_buffer"] += data
                    if not data:
                        unsafe = True
                        shutdown_requested = True
                elif data and app_id in children:
                    capture_output(app_id, children[app_id], data)
                elif not data:
                    selector.unregister(key.fileobj)
    finally:
        for app_id in list(children):
            try:
                terminate(app_id)
            except RuntimeError:
                unsafe = True
        if not unsafe:
            marker.unlink()
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()
    return 1 if unsafe else 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--app-wrapper":
        wrapper()
    else:
        sys.exit(main())
