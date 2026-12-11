import { syncBuiltInCommands } from '../src/services/assistant-commands';
import { syncAssistantCatalog } from './sync-assistant-catalog';

syncAssistantCatalog(syncBuiltInCommands).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
