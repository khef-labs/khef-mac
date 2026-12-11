import { closePool } from '../../src/db/client';
import { captureTabs } from '../../src/services/browser-tabs';

async function main() {
  const jobId = process.env.KDAG_JOB_ID;
  if (!jobId) throw new Error('Missing Kdag job ID');
  const result = await captureTabs(jobId);
  if (result.outcome === 'error' || result.outcome === 'denied')
    throw new Error(result.message || 'Chrome capture failed.');
  process.stdout.write(JSON.stringify(result));
}
main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(closePool);
