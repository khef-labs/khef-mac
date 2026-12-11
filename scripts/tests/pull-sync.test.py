"""Pull routing and assistant sync must avoid unrelated updates."""
import json
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
(ROOT / 'shadow').mkdir(exist_ok=True)


class PullSyncRouting(unittest.TestCase):
    def run_sync(self, changed, fail_once=None, switch_before_retry=False):
        with tempfile.TemporaryDirectory(dir=ROOT / 'shadow') as directory:
            root = Path(directory)
            (root / 'scripts').mkdir()
            shutil.copyfile(ROOT / 'scripts/pull-sync.sh', root / 'scripts/pull-sync.sh')
            (root / 'scripts/wait-for-api.sh').write_text('#!/bin/bash\nexit 0\n')
            bin_dir = root / 'bin'
            bin_dir.mkdir()
            git = bin_dir / 'git'
            git.write_text(f'''#!{sys.executable}
import os, sys, hashlib
from pathlib import Path
branch = os.environ.get('BRANCH', 'refs/heads/main')
pulled = Path(__file__).parent / ('pulled-' + branch.replace('/', '_'))
if sys.argv[1] == 'rev-parse':
    if sys.argv[2] == '--git-path':
        print(Path(__file__).parent / sys.argv[-1])
    elif sys.argv[2] == '--verify':
        print(sys.argv[-1].split('^')[0])
    else:
        print(('other-' if branch != 'refs/heads/main' else '') + ('after' if pulled.exists() else 'before'))
elif sys.argv[1] == 'symbolic-ref':
    print(branch)
elif sys.argv[1] == 'hash-object':
    print(hashlib.sha1(sys.stdin.buffer.read()).hexdigest())
elif sys.argv[1] == 'pull':
    pulled.touch()
elif sys.argv[1] == 'diff':
    failed = Path(os.environ['CALL_LOG'] + '.failed')
    if os.environ.get('FAIL_ONCE') == 'diff' and not failed.exists():
        failed.touch()
        print('git diff failed', file=sys.stderr)
        sys.exit(128)
    sys.stdout.buffer.write(b''.join(p.encode() + b'\\0' for p in os.environ['CHANGED'].splitlines()))
''')
            npm = bin_dir / 'npm'
            npm.write_text(f'''#!{sys.executable}
import json, os, sys
from pathlib import Path
with open(os.environ['CALL_LOG'], 'a') as out:
    out.write(json.dumps(sys.argv[1:]) + '\\n')
failed = Path(os.environ['CALL_LOG'] + '.failed')
if os.environ.get('FAIL_ONCE') in sys.argv[1:] and not failed.exists():
    failed.touch()
    sys.exit(7)
''')
            git.chmod(0o755)
            npm.chmod(0o755)
            log = root / 'calls.jsonl'
            env = {**os.environ, 'PATH': f'{bin_dir}:' + os.environ['PATH'],
                   'CHANGED': '\n'.join(changed), 'CALL_LOG': str(log),
                   'FAIL_ONCE': fail_once or ''}

            def run():
                return subprocess.run(
                    ['bash', str(root / 'scripts/pull-sync.sh')], env=env,
                    text=True, capture_output=True, timeout=10,
                )

            result = run()
            pending = bin_dir / 'khef-pull-sync-pending' / hashlib.sha1(b'refs/heads/main').hexdigest()
            if fail_once:
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('Pull sync complete.', result.stdout)
                self.assertIn('--retry-from', result.stderr)
                self.assertTrue(pending.exists())
                if switch_before_retry:
                    env['BRANCH'] = 'refs/heads/other'
                    other = run()
                    self.assertEqual(other.returncode, 0, other.stdout + other.stderr)
                    self.assertIn('Pull sync complete.', other.stdout)
                    self.assertTrue(pending.exists(), 'Another branch consumed the failed sync')
                    env['BRANCH'] = 'refs/heads/main'
                # The fake pull is already up to date on the second call.
                result = run()
                self.assertIn('Retrying unfinished sync', result.stdout)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertFalse(pending.exists())
            return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def test_prompt_agent_and_style_changes_skip_database_sync(self):
        for path in ['prompts/kf-refresh-project-knowledge.md', 'agents/reviewer.md', 'output-styles/plain.md']:
            with self.subTest(path=path):
                self.assertEqual(self.run_sync(['apps/api/lib/' + path]), [['run', 'commands:sync']])

    def test_skills_only_keep_the_narrow_sync(self):
        self.assertEqual(self.run_sync(['apps/api/lib/skills/vulns/SKILL.md']), [['run', 'skills:sync']])

    def test_kdag_and_skills_both_run(self):
        self.assertEqual(self.run_sync([
            'apps/api/db/seed/definitions/job.md', 'apps/api/lib/skills/vulns/SKILL.md',
        ]), [['run', 'db:seed:kdag'], ['run', 'skills:sync']])

    def test_commands_already_include_skills(self):
        self.assertEqual(self.run_sync([
            'apps/api/lib/prompts/kf-refresh-project-knowledge.md',
            'apps/api/lib/skills/vulns/SKILL.md',
        ]), [['run', 'commands:sync']])

    def test_actual_memory_seeds_still_run_full_sync_once(self):
        self.assertEqual(self.run_sync([
            'apps/api/db/seed/memories/khef/reference/test.md',
            'apps/api/lib/prompts/kf-refresh-project-knowledge.md',
        ]), [['run', 'db:seed:sync']])

    def test_unrelated_source_does_not_sync(self):
        self.assertEqual(self.run_sync(['apps/ui/src/pages/Test.tsx']), [])

    def test_failed_commands_are_retried_on_unchanged_head(self):
        self.assertEqual(self.run_sync(
            ['apps/api/lib/prompts/kf-refresh-project-knowledge.md'], fail_once='commands:sync',
        ), [['run', 'commands:sync'], ['run', 'commands:sync']])

    def test_failed_mixed_full_sync_is_retried_on_unchanged_head(self):
        self.assertEqual(self.run_sync([
            'apps/api/db/seed/memories/khef/reference/test.md',
            'apps/api/lib/prompts/kf-refresh-project-knowledge.md',
        ], fail_once='db:seed:sync'), [['run', 'db:seed:sync'], ['run', 'db:seed:sync']])

    def test_failed_git_diff_preserves_pending_work_and_retries(self):
        self.assertEqual(self.run_sync(
            ['apps/api/lib/prompts/kf-refresh-project-knowledge.md'], fail_once='diff',
        ), [['run', 'commands:sync']])

    def test_success_on_another_branch_does_not_consume_failed_sync(self):
        self.assertEqual(self.run_sync(
            ['apps/api/lib/prompts/kf-refresh-project-knowledge.md'],
            fail_once='commands:sync', switch_before_retry=True,
        ), [['run', 'commands:sync']] * 3)


class SeedSyncFailure(unittest.TestCase):
    def test_catalog_failure_propagates_from_full_seed_sync(self):
        with tempfile.TemporaryDirectory(dir=ROOT / 'shadow') as directory:
            root = Path(directory)
            bin_dir = root / 'bin'
            bin_dir.mkdir()
            npm = bin_dir / 'npm'
            npm.write_text('''#!/bin/bash
case " $* " in
  *" commands:sync "*) echo 'catalog failure' >&2; exit 8 ;;
  *) echo 'Seed completed' ;;
esac
''')
            curl = bin_dir / 'curl'
            curl.write_text('''#!/bin/bash
printf '{"results":[]}'
''')
            npm.chmod(0o755)
            curl.chmod(0o755)
            result = subprocess.run(
                ['bash', str(ROOT / 'apps/api/scripts/seed-and-sync.sh'), 'user'],
                env={**os.environ, 'PATH': f'{bin_dir}:' + os.environ['PATH']},
                capture_output=True, text=True, timeout=10,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('catalog failure', result.stderr)
            self.assertIn('retry npm run commands:sync', result.stderr)
            self.assertNotIn('\nDone.\n', result.stdout)


class RealGitBranchRetry(unittest.TestCase):
    def test_deleted_child_branch_does_not_block_a_later_parent_branch(self):
        with tempfile.TemporaryDirectory(dir=ROOT / 'shadow') as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.run(
                    ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
                     '-c', 'user.email=fixture@example.com', *args],
                    cwd=root, text=True, capture_output=True, check=True,
                ).stdout.strip()

            git('init', '-q')
            (root / 'README').write_text('initial\n')
            git('add', 'README')
            git('commit', '-qm', 'Initial fixture')
            before = git('rev-parse', 'HEAD')
            git('switch', '-qc', 'topic/one')
            prompt = root / 'apps/api/lib/prompts/kf-test.md'
            prompt.parent.mkdir(parents=True)
            prompt.write_text('updated prompt\n')
            git('add', str(prompt.relative_to(root)))
            git('commit', '-qm', 'Update fixture command')
            (root / 'scripts').mkdir()
            shutil.copyfile(ROOT / 'scripts/pull-sync.sh', root / 'scripts/pull-sync.sh')
            bin_dir = root / 'bin'
            bin_dir.mkdir()
            npm = bin_dir / 'npm'
            npm.write_text('''#!/bin/bash
if [[ ! -f "$FAIL_MARKER" ]]; then touch "$FAIL_MARKER"; exit 9; fi
''')
            npm.chmod(0o755)
            env = {**os.environ, 'PATH': f'{bin_dir}:' + os.environ['PATH'],
                   'FAIL_MARKER': str(root / 'failed')}

            def sync():
                return subprocess.run(
                    ['bash', str(root / 'scripts/pull-sync.sh'), '--retry-from', before],
                    env=env, text=True, capture_output=True, timeout=10,
                )

            self.assertNotEqual(sync().returncode, 0)
            git('switch', '--detach', '-q')
            git('branch', '-D', 'topic/one')
            git('switch', '-qc', 'topic')
            result = sync()
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('Pull sync complete.', result.stdout)


class AssistantContentSync(unittest.TestCase):
    def test_only_changed_contents_are_written(self):
        with tempfile.TemporaryDirectory(dir=ROOT / 'shadow') as directory:
            root = Path(directory)
            env = dict(os.environ)
            for name in ['KF_COMMANDS_DIR', 'KF_SKILLS_DIR', 'KF_AGENTS_DIR', 'KF_OUTPUT_STYLES_DIR',
                         'CLAUDE_COMMANDS_DIR', 'CLAUDE_SKILLS_DIR', 'CLAUDE_AGENTS_DIR',
                         'CLAUDE_OUTPUT_STYLES_DIR', 'CODEX_PROMPTS_DIR', 'CODEX_SKILLS_DIR']:
                path = root / name
                path.mkdir()
                env[name] = str(path)
            source = Path(env['KF_COMMANDS_DIR'])
            (source / 'kf-alpha.md').write_text('alpha v1\n')
            (source / 'kf-beta.md').write_text('beta v1\n')

            def sync():
                result = subprocess.run(
                    ['node', '--import', 'tsx', '-e',
                     "const {syncBuiltInCommands}=require('./src/services/assistant-commands'); "
                     "for (const a of ['claude-code','codex-cli']) { "
                     "const c=syncBuiltInCommands(a).filter(x=>x.action!=='unchanged'); "
                     "console.log(c.length ? JSON.stringify(c) : 'up to date'); }"],
                    cwd=ROOT / 'apps/api', env=env,
                    capture_output=True, text=True, timeout=30,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return result.stdout

            sync()
            targets = [p for p in root.rglob('*.md') if source not in p.parents]
            self.assertEqual(len(targets), 6)  # Claude command, Codex prompt and skill per source.
            for target in targets:
                os.utime(target, ns=(1_000_000_000, 1_000_000_000))
            custom = Path(env['CLAUDE_COMMANDS_DIR']) / 'personal.md'
            custom.write_text('keep my command\n')
            output = sync()
            self.assertIn('up to date', output)
            self.assertTrue(all(p.stat().st_mtime_ns == 1_000_000_000 for p in targets))

            (source / 'kf-alpha.md').write_text('alpha v2\n')
            output = sync()
            self.assertNotIn('kf-beta', output)
            for target in targets:
                if 'kf-alpha' in str(target):
                    self.assertEqual(target.read_text(), 'alpha v2\n')
                else:
                    self.assertEqual(target.stat().st_mtime_ns, 1_000_000_000)
                    self.assertEqual(target.read_text(), 'beta v1\n')
            self.assertEqual(custom.read_text(), 'keep my command\n')


if __name__ == '__main__':
    unittest.main()
