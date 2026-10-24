#!/usr/bin/env python3
"""Pair a Codex PreCompact cursor with the following compact SessionStart."""

import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from typing import Optional


def state_file(session_id: str) -> Path:
    root = Path(os.environ.get("KHEF_COMPACT_HOOK_STATE_DIR") or tempfile.gettempdir()) / "khef-codex-compact"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    return root / (hashlib.sha256(session_id.encode()).hexdigest() + ".json")


def precompact(event: dict) -> None:
    session_id, transcript = event.get("session_id"), event.get("transcript_path")
    if not isinstance(session_id, str) or not isinstance(transcript, str):
        return
    try:
        size = Path(transcript).stat().st_size
        target = state_file(session_id)
        temp = target.with_suffix(".tmp")
        temp.write_text(json.dumps({"path": transcript, "offset": size, "at": time.time()}))
        os.chmod(temp, 0o600)
        temp.replace(target)
    except OSError:
        return


def compacted_after(transcript: Path, offset: int) -> Optional[str]:
    try:
        with transcript.open("rb") as stream:
            if stream.seek(0, os.SEEK_END) < offset:
                return None
            stream.seek(offset)
            latest = None
            for line in stream:
                try:
                    record = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    continue
                if record.get("type") == "compacted" and isinstance(record.get("timestamp"), str):
                    latest = record["timestamp"]
            return latest
    except OSError:
        return None


def session_start(event: dict) -> None:
    if event.get("source") != "compact":
        return
    session_id, transcript = event.get("session_id"), event.get("transcript_path")
    if not isinstance(session_id, str) or not isinstance(transcript, str):
        return
    target = state_file(session_id)
    try:
        state = json.loads(target.read_text())
    except (OSError, ValueError):
        return
    if state.get("path") != transcript or time.time() - state.get("at", 0) > 600:
        return
    offset = state.get("offset")
    if not isinstance(offset, int) or offset < 0:
        return

    # The compacted record may be flushed just after this hook begins. Only a
    # record appended after PreCompact belongs to this invocation.
    event_at = None
    for _ in range(12):
        event_at = compacted_after(Path(transcript), offset)
        if event_at:
            break
        time.sleep(0.25)
    target.unlink(missing_ok=True)
    if not event_at:
        return

    context = (
        f"Codex just compacted this session at {event_at}. Before continuing the task, "
        "write a concise factual account of the context you retained: the user goal, "
        "decisions, completed work, current state, and next actions. Call the Khef "
        f"save_compaction_summary tool with session_id {session_id}, event_at {event_at}, "
        "and that account as content. Describe only what you actually retain; do not "
        "claim to have decrypted the compaction item. If the tool reports that this "
        "exact event is not synced yet, retry once; otherwise report the failure "
        "and continue the task."
    )
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": context}}))


if __name__ == "__main__":
    try:
        payload = json.load(sys.stdin)
        if sys.argv[1] == "pre":
            precompact(payload)
        elif sys.argv[1] == "start":
            session_start(payload)
    except (IndexError, ValueError, TypeError):
        pass
