import { syncBuiltInSkills } from '../src/services/assistant-commands';
import { syncAssistantCatalog } from './sync-assistant-catalog';

syncAssistantCatalog(syncBuiltInSkills).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
