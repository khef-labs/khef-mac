import sys
import unittest
import importlib.util
import types
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src' / 'services' / 'vector'))

from embed_memory import over_memory_limit, peak_rss_mb, phys_footprint_mb


class EmbedMemoryTests(unittest.TestCase):
    def test_peak_rss_units_on_macos_and_linux(self):
        self.assertEqual(peak_rss_mb(4 * 1024 * 1024 * 1024, 'darwin'), 4096)
        self.assertEqual(peak_rss_mb(4 * 1024 * 1024, 'linux'), 4096)

    def test_either_counter_trips_cap_and_zero_disables_it(self):
        self.assertTrue(over_memory_limit(4096, 4096, None))
        self.assertTrue(over_memory_limit(4096, 1800, 4500))
        self.assertTrue(over_memory_limit(4096, 1800, 2200, 4500))
        self.assertFalse(over_memory_limit(4096, 1800, 2200))
        self.assertFalse(over_memory_limit(0, 9000, 9000))

    def test_server_restarts_when_peak_memory_exceeds_cap(self):
        fake_transformers = types.ModuleType('sentence_transformers')
        fake_transformers.SentenceTransformer = object
        fake_torch = types.ModuleType('torch')
        fake_torch.backends = types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: False))
        fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)
        spec = importlib.util.spec_from_file_location(
            'embed_server_test',
            Path(__file__).resolve().parents[2] / 'src' / 'services' / 'vector' / 'embed_server.py',
        )
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {
            'sentence_transformers': fake_transformers,
            'torch': fake_torch,
            'llama_index': types.ModuleType('llama_index'),
        }):
            spec.loader.exec_module(module)
        with patch.object(module, 'peak_rss_mb', return_value=4500), \
             patch.object(module, 'phys_footprint_mb', return_value=1800), \
             patch.object(module, '_mps_driver_memory_mb', return_value=None), \
             patch.object(module, '_restart') as restart:
            module._maybe_self_restart()
            restart.assert_called_once()
            self.assertIn('memory cap 4096 MiB', restart.call_args.args[0])

    def test_macos_footprint_is_available(self):
        if sys.platform == 'darwin':
            self.assertGreater(phys_footprint_mb(), 0)
        else:
            self.assertIsNone(phys_footprint_mb())


if __name__ == '__main__':
    unittest.main()
