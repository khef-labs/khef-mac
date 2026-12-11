import { runAudit } from './npm-audit';

runAudit('khef-editor').catch(error => {
  console.error(error);
  process.exit(1);
});
