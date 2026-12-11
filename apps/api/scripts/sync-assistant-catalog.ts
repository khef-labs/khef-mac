import * as dotenv from 'dotenv';
import { expand } from 'dotenv-expand';
import { resolve } from 'path';
import { closePool } from '../src/db/client';
import { SyncResult } from '../src/services/assistant-commands';
import { syncAssistantPromptCopies } from '../src/services/assistant-prompt-sync';

/** Load the same expanded connection settings as the API and fail on sync errors. */
export async function syncAssistantCatalog(
  syncFiles: (assistant: string) => SyncResult[],
  syncCopies: typeof syncAssistantPromptCopies = syncAssistantPromptCopies,
): Promise<void> {
  expand(dotenv.config({ path: resolve(__dirname, '../.env'), quiet: true }));
  try {
    // Shared catalog entries must see both new installed versions, rather than
    // rejecting the first update against the other assistant's old copy.
    const installed = ['claude-code', 'codex-cli'].map(assistant => ({
      assistant, files: syncFiles(assistant),
    }));
    for (const { assistant, files } of installed) {
      const database = await syncCopies(assistant, files.map(file => file.file_path));
      const changes = files.filter(file => file.action !== 'unchanged');
      for (const file of changes) {
        console.log(`${assistant}: ${file.action} ${file.name} → ${file.file_path}`);
      }
      for (const prompt of database.filter(prompt => prompt.action !== 'unchanged')) {
        console.log(`${assistant}: updated database prompt ${prompt.id}`);
      }
      if (changes.length === 0 && database.every(prompt => prompt.action === 'unchanged')) {
        console.log(`${assistant}: files and database copies are up to date.`);
      }
    }
  } finally {
    await closePool();
  }
}
