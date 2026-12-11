#!/usr/bin/env python3
"""Read the latest recorded model settings without loading a whole transcript."""
import json
import re
import sys


def reverse_lines(path):
    with open(path, 'rb') as stream:
        stream.seek(0, 2)
        position = stream.tell()
        carry = b''
        while position:
            count = min(position, 65536)
            position -= count
            stream.seek(position)
            parts = (stream.read(count) + carry).split(b'\n')
            carry = parts[0]
            yield from reversed(parts[1:])
        if carry:
            yield carry


def latest_settings(path, assistant):
    for line in reverse_lines(path):
        try:
            entry = json.loads(line)
            if not isinstance(entry, dict):
                continue
            if assistant == 'codex-cli':
                if entry.get('type') in ('turn_context', 'session_meta'):
                    payload = entry.get('payload') or {}
                    model = payload.get('model')
                    effort = payload.get('effort', payload.get('reasoning_effort'))
                elif entry.get('role') == 'assistant':
                    model, effort = entry.get('model'), entry.get('effort')
                else:
                    continue
            elif entry.get('type') == 'assistant':
                model = (entry.get('message') or {}).get('model')
                effort = entry.get('effort', entry.get('perTurnEffort'))
            elif entry.get('type') == 'api-request':
                payload = entry.get('params') or {}
                model = payload.get('model')
                effort = (payload.get('output_config') or {}).get('effort')
            else:
                continue
            if not isinstance(model, str) or not re.fullmatch(r'[\w.:-]+', model):
                continue
            if not isinstance(effort, str) or not re.fullmatch(r'[a-zA-Z][\w-]{0,31}', effort):
                effort = 'effort unknown'
            return f'{model} {effort}'
        except (ValueError, AttributeError, TypeError):
            continue
    return ''


if __name__ == '__main__':
    try:
        print(latest_settings(sys.argv[1], sys.argv[2]))
    except (OSError, IndexError):
        pass
