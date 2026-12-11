"""Check startup port ownership without loading a model or touching port 9100."""
import contextlib
import io
import os
from pathlib import Path
import socket
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'apps/api/src/services/vector'))
import embed_server


class EmbedStartup(unittest.TestCase):
    def test_busy_port_does_not_load_model(self):
        with socket.socket() as owner:
            owner.bind(('127.0.0.1', 0))
            owner.listen()
            port = owner.getsockname()[1]
            with patch.dict(os.environ, {'VECTOR_ENABLED': 'true'}), \
                    patch.object(sys, 'argv', ['embed_server.py', '--port', str(port)]), \
                    patch.object(embed_server, 'SentenceTransformer') as load, \
                    contextlib.redirect_stderr(io.StringIO()) as errors:
                with self.assertRaises(SystemExit) as raised:
                    embed_server.main()
                self.assertEqual(raised.exception.code, 78)
                load.assert_not_called()
                self.assertIn('already in use', errors.getvalue())

    def test_model_failure_releases_reserved_port(self):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]

        def fail_loading(*args, **kwargs):
            with socket.socket() as contender:
                with self.assertRaises(OSError):
                    contender.bind(('127.0.0.1', port))
            raise RuntimeError('model unavailable')

        with patch.dict(os.environ, {'VECTOR_ENABLED': 'true'}), \
                patch.object(sys, 'argv', ['embed_server.py', '--port', str(port)]), \
                patch.object(embed_server, 'SentenceTransformer', side_effect=fail_loading), \
                patch.object(embed_server, 'suppress_output', contextlib.nullcontext):
            with self.assertRaisesRegex(RuntimeError, 'model unavailable'):
                embed_server.main()
        with socket.socket() as contender:
            contender.bind(('127.0.0.1', port))


if __name__ == '__main__':
    unittest.main()
