const fs = require('node:fs');
const gate = fs.readFileSync(0, 'utf8').trim();
// The test opens the gate after observing both workers, independent of CPU load.
const poll = setInterval(() => {
  if (fs.existsSync(gate)) {
    clearInterval(poll);
    process.stdout.write(JSON.stringify({ job_id: process.env.KDAG_JOB_ID }));
  }
}, 25);
