#!/usr/bin/env tsx
/**
 * kdag code step for the import-claude-artifact definition.
 * Reads the job input (raw artifact HTML) from stdin, calls the API to
 * classify and import it, writes the result to stdout.
 *
 * The job's `artifact_html` input is passed via input_source: job_input,
 * which sends its content straight to stdin with no JSON envelope — kdag's
 * template substitution (input_source: template) has no escaping, so it
 * cannot safely carry raw HTML containing quotes/newlines as a JSON field.
 * See the import-claude-artifact plan memory for why.
 */

const API_URL = process.env.KHEF_API_URL || 'http://localhost:3201';
const DEFAULT_PROJECT_ID = process.env.ARTIFACT_IMPORT_PROJECT_ID || 'khef';

let input = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk: string) => {
  input += chunk;
});
process.stdin.on('end', async () => {
  try {
    // Check emptiness via trim, but pass the ORIGINAL input through
    // untouched — trimming would silently alter the artifact's HTML
    // byte-for-byte (e.g. leading/trailing whitespace inside <pre> content
    // near the document boundary).
    if (!input.trim()) {
      console.error('No artifact HTML provided in job input');
      process.exit(1);
    }
    const html = input;

    const res = await fetch(`${API_URL}/api/artifacts/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        html,
        project_id: DEFAULT_PROJECT_ID,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text();
      console.error(`Import failed: ${res.status} ${errBody}`);
      process.exit(1);
    }

    const result = await res.json();
    console.error(
      `Imported artifact as ${result.memory?.type} memory ${result.memory?.id} (verdict: ${result.verdict})`
    );
    process.stdout.write(
      JSON.stringify({
        memory_id: result.memory?.id,
        verdict: result.verdict, // effective verdict — used to create the memory
        memory_type: result.memory?.type,
        // Raw classifier output kept nested, mirroring the API response
        // shape, so a forced `mode` never mixes effective verdict with
        // raw classifier confidence/reasons in the job output.
        classification: result.classification,
      })
    );
  } catch (err: any) {
    console.error(`Failed to import artifact: ${err.message}`);
    process.exit(1);
  }
});
