import importlib.util
from pathlib import Path
import json
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('session_model', Path(__file__).resolve().parents[1] / 'session-model.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class SessionModelTests(unittest.TestCase):
    def settings(self, records, assistant='codex-cli', suffix=''):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'test.jsonl'
            path.write_text(''.join(json.dumps(record, ensure_ascii=False) + '\n' for record in records) + suffix)
            return helper.latest_settings(path, assistant)

    def test_reverse_reader_handles_large_unicode_lines_and_partial_append(self):
        self.assertEqual(self.settings([
            {'type':'turn_context','payload':{'model':'old','effort':'low'}},
            {'type':'response_item','payload':{'text':'résumé' * 30000}},
            {'type':'turn_context','payload':{'model':'gpt-6.1-sol','effort':'medium'}},
        ], suffix='{"type":"turn_context","payload":'), 'gpt-6.1-sol medium')

    def test_claude_synthetic_records_do_not_replace_real_model(self):
        self.assertEqual(self.settings([
            {'type':'assistant','perTurnEffort':'high','message':{'model':'claude-opus-5-5'}},
            {'type':'assistant','effort':'low','message':{'model':'<synthetic>'}},
        ], 'claude-code'), 'claude-opus-5-5 high')

    def test_claude_request_is_a_valid_latest_setting(self):
        self.assertEqual(self.settings([
            {'type':'api-request','params':{'model':'claude-opus-5-5','output_config':{'effort':'medium'}}},
        ], 'claude-code'), 'claude-opus-5-5 medium')

    def test_missing_effort_is_unknown(self):
        self.assertEqual(self.settings([
            {'type':'turn_context','payload':{'model':'gpt-new'}},
        ]), 'gpt-new effort unknown')

    def test_empty_and_non_object_records_are_ignored(self):
        self.assertEqual(self.settings([None, [], {'type':'user','model':'untrusted'}]), '')


if __name__ == '__main__':
    unittest.main()
