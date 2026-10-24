import { syncBuiltInCommands } from '../src/services/assistant-commands';

const results = syncBuiltInCommands('codex-cli');
const changed = results.filter((result) => result.action !== 'unchanged');

if (changed.length === 0) {
  console.log('Codex prompts and skills are up to date.');
} else {
  for (const result of changed) {
    console.log(`${result.action} ${result.name} → ${result.file_path}`);
  }
}
