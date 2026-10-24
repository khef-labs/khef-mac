import { syncBuiltInSkills } from '../src/services/assistant-commands';

for (const assistant of ['claude-code', 'codex-cli']) {
  const changed = syncBuiltInSkills(assistant).filter((result) => result.action !== 'unchanged');
  if (changed.length === 0) {
    console.log(`${assistant}: built-in skills are up to date.`);
    continue;
  }
  for (const result of changed) {
    console.log(`${assistant}: ${result.action} ${result.name} → ${result.file_path}`);
  }
}
