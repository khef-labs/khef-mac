"""Run with apps/api/.venv/bin/python3; uses cached model and an isolated port."""
import json
import math
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
with socket.socket() as listener:
    listener.bind(('127.0.0.1', 0))
    port = listener.getsockname()[1]

with tempfile.TemporaryFile(mode='w+') as log:
    process = subprocess.Popen(
        [sys.executable, str(ROOT / 'apps/api/src/services/vector/embed_server.py'),
         '--port', str(port)],
        env={**os.environ, 'VECTOR_ENABLED': 'true', 'PYTHONUNBUFFERED': '1'},
        stdout=log, stderr=log,
    )
    def request(path, payload=None):
        body = None if payload is None else json.dumps(payload).encode()
        req = urllib.request.Request(
            f'http://127.0.0.1:{port}{path}', data=body,
            headers={'Content-Type': 'application/json'},
        )
        with urllib.request.urlopen(req, timeout=30) as response:
            return json.load(response)
    try:
        deadline = time.monotonic() + 120
        while True:
            try:
                health = request('/health')
                break
            except (urllib.error.URLError, TimeoutError):
                if process.poll() is not None or time.monotonic() > deadline:
                    log.seek(0)
                    raise RuntimeError(log.read())
                time.sleep(0.25)
        assert health['model'] == 'all-mpnet-base-v2', health
        assert health['dimensions'] == 768, health
        result = request('/embed', {'texts': ['Khef runtime smoke test', 'Source code indexing']})
        assert len(result['embeddings']) == 2, result
        for vector in result['embeddings']:
            assert len(vector) == 768 and all(math.isfinite(x) for x in vector)
            assert any(x != 0 for x in vector)
        for language, code in [
            ('python', 'def hello(name):\n    return "hello " + name\n'),
            ('typescript', 'export function hello(name: string) { return `hello ${name}`; }'),
        ]:
            result = request('/chunk', {'code': code, 'language': language})
            assert result['method'] == f'ast_{language}', result
            assert any('hello' in c['content'] for c in result['chunks']), result
        try:
            request('/embed', {'texts': ['valid', None]})
            raise AssertionError('Invalid embedding input accepted')
        except urllib.error.HTTPError as error:
            assert error.code == 400, error.code
        print('PASS: cached model, 768-dimensional embeddings, Python/TypeScript AST chunks, invalid-input rejection')
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
