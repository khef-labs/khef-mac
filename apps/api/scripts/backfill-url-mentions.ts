import '../src/env';
import { advanceUrlIndex } from '../src/services/url-mention-index';
import { closePool } from '../src/db/client';

async function main() {
  let indexed = 0;
  for (;;) {
    const result = await advanceUrlIndex(250);
    indexed += result.indexed;
    if (!result.pending) break;
    // Includes the advisory-lock-busy case; do not spin against the API worker.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  console.log(JSON.stringify({ indexed, registration_complete: true }));
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(closePool);
