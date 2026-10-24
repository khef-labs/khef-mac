const fs = require('node:fs');

process.stdout.write(JSON.stringify({
  job_id: process.env.KDAG_JOB_ID,
  input: fs.readFileSync(0, 'utf8'),
}));
