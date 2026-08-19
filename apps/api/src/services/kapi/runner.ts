/**
 * kapi request runner.
 *
 * Variable interpolation + pre-script hook + undici fetch with manual redirect
 * handling + post-script and test-script hooks + insert into kapi.runs.
 * Pre/post/test scripts run inside an isolated-vm sandbox (see sandbox.ts).
 * Env var writes from scripts are persisted back to the active environment
 * between runs. Post scripts run after the response and before the test
 * script — the slot for side effects like extracting a response value into
 * an env var; test scripts stay the assertion slot.
 */

import { Agent, request as undiciRequest } from 'undici';
import { query, querySingle } from '../../db/client';
import { KapiError } from './folders';
import { resolveEnvValues, writeEnvVarFromScript } from './environments';
import { getRequestRawById } from './requests';
import { getFolderById } from './folders';
import { decryptSecretB64, MASK } from './secrets';
import { runPreScript, runPostScript, runTestScript, type TestResult } from './sandbox';
import type {
  KapiAuthConfig,
  KapiHttpMethod,
  KapiKeyValue,
  KapiRun,
  KapiScriptLanguage,
} from './types';

const MAX_BODY_CAPTURE = 1_000_000; // 1 MB
const DEFAULT_TIMEOUT_MS = 30_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guard an id-scoped lookup: reject a missing / malformed id with a clean 400
 * before it reaches Postgres. Without this, `undefined` (or any non-UUID
 * string) flows into `WHERE id = $1` against a `uuid` column and surfaces as a
 * raw 500 ("invalid input syntax for type uuid \"undefined\"").
 */
function assertUuid(id: string | undefined | null, label = 'id'): string {
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new KapiError(400, `Invalid ${label}: expected a UUID, got ${JSON.stringify(id)}`);
  }
  return id;
}

const secureAgent = new Agent();
const insecureAgent = new Agent({ connect: { rejectUnauthorized: false } });

const SECRET_HEADER_PATTERNS = [
  /authorization/i,
  /cookie/i,
  /x-api-key/i,
  /api-key/i,
  /proxy-authorization/i,
];

function interpolate(input: string, vars: Record<string, string>): string {
  return input.replace(/{{\s*([\w.-]+)\s*}}/g, (_, key) => {
    return vars[key] !== undefined ? vars[key] : `{{${key}}}`;
  });
}

function applyAuth(
  auth: KapiAuthConfig | null | undefined,
  vars: Record<string, string>,
  headers: KapiKeyValue[]
): KapiKeyValue[] {
  if (!auth || auth.kind === 'none') return headers;
  const out = [...headers];
  if (auth.kind === 'bearer' && auth.tokenVar) {
    const token = vars[auth.tokenVar];
    if (token) out.push({ key: 'Authorization', value: `Bearer ${token}`, enabled: true });
  } else if (auth.kind === 'basic' && auth.username && auth.passwordVar) {
    const pass = vars[auth.passwordVar] ?? '';
    const encoded = Buffer.from(`${auth.username}:${pass}`).toString('base64');
    out.push({ key: 'Authorization', value: `Basic ${encoded}`, enabled: true });
  } else if (auth.kind === 'api-key' && auth.headerName && auth.tokenVar) {
    const token = vars[auth.tokenVar];
    if (token) out.push({ key: auth.headerName, value: token, enabled: true });
  }
  return out;
}

function kvArrayToHeadersObject(kv: KapiKeyValue[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of kv) {
    if (!item.enabled) continue;
    if (!item.key) continue;
    out[item.key] = item.value ?? '';
  }
  return out;
}

function headersObjectToKvArray(obj: Record<string, string>): KapiKeyValue[] {
  return Object.entries(obj).map(([key, value]) => ({
    key,
    value: value ?? '',
    enabled: true,
  }));
}

function buildUrl(
  baseUrl: string | null | undefined,
  path: string,
  queryParams: KapiKeyValue[]
): string {
  // If path is already absolute (e.g. folder-less ad-hoc override),
  // skip the base_url join. Prevents `basehttp://…` concatenations.
  const isAbsolute = /^https?:\/\//i.test(path);
  const base = (baseUrl ?? '').replace(/\/$/, '');
  let url: string;
  if (isAbsolute) {
    url = path;
  } else {
    const p = path.startsWith('/') || !base ? path : `/${path}`;
    url = base ? `${base}${p}` : p;
  }
  const enabled = queryParams.filter((q) => q.enabled && q.key);
  if (enabled.length === 0) return url;
  const search = enabled
    .map((q) => `${encodeURIComponent(q.key)}=${encodeURIComponent(q.value ?? '')}`)
    .join('&');
  return url.includes('?') ? `${url}&${search}` : `${url}?${search}`;
}

function redactHeaders(headers: KapiKeyValue[]): KapiKeyValue[] {
  return headers.map((h) => {
    // Mask when the header is explicitly flagged secret OR its name looks
    // sensitive. The is_secret path covers custom names (e.g. X-My-Token) that
    // no pattern matches, so a decrypted secret never lands in the run record.
    // Also drop any ciphertext that rode along on the entry.
    if (h.is_secret || SECRET_HEADER_PATTERNS.some((re) => re.test(h.key))) {
      return { ...h, value: MASK, secret_ciphertext: undefined };
    }
    return h;
  });
}

function redactResponseHeaders(
  headers: Array<[string, string]>
): Array<[string, string]> {
  return headers.map(([k, v]) =>
    SECRET_HEADER_PATTERNS.some((re) => re.test(k)) ? [k, MASK] : [k, v]
  );
}

interface RunOptions {
  /** If true, use an Agent that accepts self-signed certs. Off by default. */
  allow_insecure_tls?: boolean;
  /** Max redirects to follow. Default 0 (manual — surfaces 3xx to caller). */
  max_redirects?: number;
  /** Override timeout in ms. */
  timeout_ms?: number;
  /**
   * Run against a specific environment instead of the collection's active one.
   * Must belong to the same collection as the request. When omitted, the
   * collection's `is_active = TRUE` environment is used (the UI-selected env).
   * This lets a caller probe a non-active env without flipping the global
   * active-env state.
   */
  environment_id?: string | null;
  /**
   * Aborts the upstream undici call and sandbox fetches. Wire this from the
   * Fastify route's request.raw `close` event so client disconnects stop
   * in-flight work instead of racing to completion.
   */
  signal?: AbortSignal;
}

export interface RunResult extends KapiRun {}

/**
 * Execute a request that's already saved in the DB.
 */
export async function runSavedRequest(
  requestId: string,
  options: RunOptions = {}
): Promise<RunResult> {
  // Raw fetch: secret header values arrive as ciphertext and must be decrypted
  // before send. getRequestById would return them blanked.
  const req = await getRequestRawById(requestId);
  if (!req) throw new KapiError(404, 'Request not found');
  const folder = await getFolderById(req.folder_id);
  if (!folder) throw new KapiError(404, 'Folder not found');

  // Resolve which environment to run against. An explicit environment_id
  // override wins over the collection's active env — validated to belong to
  // the same collection so a caller can't borrow another collection's vars.
  let runEnv: { id: string; collection_id: string } | null;
  if (options.environment_id != null) {
    assertUuid(options.environment_id, 'environment_id');
    runEnv = await querySingle<{ id: string; collection_id: string }>(
      `SELECT id, collection_id FROM kapi.environments WHERE id = $1`,
      [options.environment_id]
    );
    if (!runEnv) throw new KapiError(404, 'Environment not found');
    if (runEnv.collection_id !== folder.collection_id) {
      throw new KapiError(
        400,
        'environment_id belongs to a different collection than the request'
      );
    }
  } else {
    runEnv = await querySingle<{ id: string; collection_id: string }>(
      `SELECT id, collection_id FROM kapi.environments
       WHERE collection_id = $1 AND is_active = TRUE
       LIMIT 1`,
      [folder.collection_id]
    );
  }
  const envVars = runEnv ? await resolveEnvValues(runEnv.id) : {};

  const preScript: InlineScript | null = req.pre_script_content
    ? { content: req.pre_script_content, language: req.pre_script_language }
    : null;
  const postScript: InlineScript | null = req.post_script_content
    ? { content: req.post_script_content, language: req.post_script_language }
    : null;
  const testScript: InlineScript | null = req.test_script_content
    ? { content: req.test_script_content, language: req.test_script_language }
    : null;

  // If the caller didn't explicitly pass allow_insecure_tls, fall back to
  // the collection's stored preference so the toggle survives devices /
  // sessions without the UI always having to resend it.
  const resolvedOptions: RunOptions = { ...options };
  if (resolvedOptions.allow_insecure_tls === undefined) {
    const row = await querySingle<{ allow_insecure_tls: boolean }>(
      `SELECT allow_insecure_tls FROM kapi.collections WHERE id = $1`,
      [folder.collection_id]
    );
    resolvedOptions.allow_insecure_tls = row?.allow_insecure_tls ?? false;
  }

  // Interpolate param key/value BEFORE buildUrl encodes them. If we encoded
  // first and then ran interpolate over the final URL string, any {{var}}
  // placeholder inside a param value would have been URL-encoded to
  // %7B%7Bvar%7D%7D and the interpolate regex would never match — the
  // server would receive literal '{{var}}' on the wire.
  const interpolatedQueryParams = req.query_params.map((q) => ({
    ...q,
    key: interpolate(q.key ?? '', envVars),
    value: interpolate(q.value ?? '', envVars),
  }));

  // Decrypt secret header values before send. Keep the is_secret flag on the
  // entry so the stored run record (redactHeaders) masks it — the decrypted
  // value only ever exists on the wire, never in kapi.runs.resolved_headers.
  const resolvedHeaders = req.headers.map((h) =>
    h.is_secret && h.secret_ciphertext
      ? { ...h, value: decryptSecretB64(h.secret_ciphertext), secret_ciphertext: undefined }
      : h
  );

  return executeAndRecord({
    collectionId: folder.collection_id,
    requestId: req.id,
    folderId: folder.id,
    environmentId: runEnv?.id ?? null,
    method: req.method,
    url: interpolate(
      buildUrl(folder.base_url, req.path, interpolatedQueryParams),
      envVars
    ),
    headers: applyAuth(
      req.auth_override ?? folder.default_auth,
      envVars,
      resolvedHeaders
    ).map((h) => ({
      ...h,
      value: interpolate(h.value ?? '', envVars),
    })),
    body: req.body_type === 'none' ? null : interpolate(req.body_content, envVars),
    envValues: envVars,
    preScript,
    postScript,
    testScript,
    options: resolvedOptions,
  });
}

export interface AdHocRunInput {
  collection_id: string;
  method: KapiHttpMethod;
  url: string;
  headers?: KapiKeyValue[];
  body?: string | null;
  environment_id?: string | null;
  options?: RunOptions;
}

export async function runAdHoc(input: AdHocRunInput): Promise<RunResult> {
  const envVars = input.environment_id
    ? await resolveEnvValues(input.environment_id)
    : {};
  return executeAndRecord({
    collectionId: input.collection_id,
    requestId: null,
    folderId: null,
    environmentId: input.environment_id ?? null,
    method: input.method,
    url: interpolate(input.url, envVars),
    headers: (input.headers ?? []).map((h) => ({
      ...h,
      value: interpolate(h.value ?? '', envVars),
    })),
    body: input.body ? interpolate(input.body, envVars) : null,
    envValues: envVars,
    preScript: null,
    postScript: null,
    testScript: null,
    options: input.options ?? {},
  });
}

interface InlineScript {
  content: string;
  language: KapiScriptLanguage;
}

interface ExecuteInput {
  collectionId: string;
  requestId: string | null;
  folderId: string | null;
  environmentId: string | null;
  method: KapiHttpMethod;
  url: string;
  headers: KapiKeyValue[];
  body: string | null;
  envValues: Record<string, string>;
  preScript: InlineScript | null;
  postScript: InlineScript | null;
  testScript: InlineScript | null;
  options: RunOptions;
}

async function executeAndRecord(input: ExecuteInput): Promise<RunResult> {
  let method: KapiHttpMethod = input.method;
  let url = input.url;
  let headers: KapiKeyValue[] = input.headers;
  let body: string | null = input.body;

  let preScriptLog: string | null = null;
  let preScriptError: string | null = null;
  let preScriptEnvWrites: Record<string, string> | null = null;

  // --- Pre-script ---
  if (input.preScript && input.preScript.language === 'javascript') {
    const pre = await runPreScript(input.preScript.content, {
      request: {
        method,
        url,
        headers: kvArrayToHeadersObject(headers),
        body,
      },
      env: input.envValues,
      allowInsecureTls: input.options.allow_insecure_tls,
      signal: input.options.signal,
    });
    // Apply mutations. Method is validated against the whitelist; an invalid
    // override is ignored so a script can't send arbitrary verbs.
    if (isHttpMethod(pre.request.method)) method = pre.request.method;
    url = pre.request.url;
    headers = headersObjectToKvArray(pre.request.headers);
    body = pre.request.body;
    preScriptEnvWrites = pre.env_writes ?? null;
    preScriptLog = pre.log || null;
    preScriptError = pre.error;
  }

  const startedAt = Date.now();
  let responseStatus: number | null = null;
  let responseHeaders: Array<[string, string]> | null = null;
  let responseBody: string | null = null;
  let httpErrorMessage: string | null = null;

  try {
    const headersObj = kvArrayToHeadersObject(headers);
    const dispatcher = input.options.allow_insecure_tls ? insecureAgent : secureAgent;
    // undici.request does not follow redirects by default — 3xx surfaces to
    // the caller. This sidesteps the known undici redirect-leakage CVE class
    // and is the desired behavior for a pen-testing tool anyway. To opt into
    // following redirects, a RedirectHandler interceptor will be added to the
    // dispatcher in a follow-up.
    const res = await undiciRequest(url, {
      method,
      headers: headersObj,
      body: body ?? undefined,
      dispatcher,
      headersTimeout: input.options.timeout_ms ?? DEFAULT_TIMEOUT_MS,
      bodyTimeout: input.options.timeout_ms ?? DEFAULT_TIMEOUT_MS,
      signal: input.options.signal,
    });

    responseStatus = res.statusCode;

    const hdrEntries: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(res.headers)) {
      if (Array.isArray(v)) hdrEntries.push([k, v.join(', ')]);
      else if (v !== undefined) hdrEntries.push([k, String(v)]);
    }
    responseHeaders = redactResponseHeaders(hdrEntries);

    responseBody = await readCappedBody(res.body);
  } catch (err) {
    if (input.options.signal?.aborted) {
      httpErrorMessage = 'Canceled';
    } else {
      httpErrorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  const elapsedMs = Date.now() - startedAt;

  const responseHeadersObj: Record<string, string> = {};
  for (const [k, v] of responseHeaders ?? []) responseHeadersObj[k] = v;
  const sandboxRequest = {
    method,
    url,
    headers: kvArrayToHeadersObject(headers),
    body,
  };

  // --- Post script (side effects: extract response values into env vars) ---
  // Runs after the response and before the test script. Its env snapshot
  // includes the pre-script's writes so a chained value survives the run.
  let postScriptLog: string | null = null;
  let postScriptError: string | null = null;
  let postScriptEnvWrites: Record<string, string> | null = null;

  if (
    input.postScript &&
    input.postScript.language === 'javascript' &&
    responseStatus !== null
  ) {
    const post = await runPostScript(input.postScript.content, {
      request: sandboxRequest,
      response: {
        status: responseStatus,
        headers: responseHeadersObj,
        body: responseBody,
      },
      env: { ...input.envValues, ...(preScriptEnvWrites ?? {}) },
      allowInsecureTls: input.options.allow_insecure_tls,
      signal: input.options.signal,
    });
    postScriptEnvWrites = post.env_writes ?? null;
    postScriptLog = post.log || null;
    postScriptError = post.error;
  }

  // --- Test script ---
  let testScriptLog: string | null = null;
  let testScriptError: string | null = null;
  let testScriptEnvWrites: Record<string, string> | null = null;
  let testResults: TestResult[] | null = null;

  if (
    input.testScript &&
    input.testScript.language === 'javascript' &&
    responseStatus !== null
  ) {
    const test = await runTestScript(input.testScript.content, {
      request: sandboxRequest,
      response: {
        status: responseStatus,
        headers: responseHeadersObj,
        body: responseBody,
      },
      // The test script sees earlier scripts' writes so it can assert on a
      // value the post script just extracted.
      env: {
        ...input.envValues,
        ...(preScriptEnvWrites ?? {}),
        ...(postScriptEnvWrites ?? {}),
      },
      allowInsecureTls: input.options.allow_insecure_tls,
      signal: input.options.signal,
    });
    testScriptEnvWrites = test.env_writes ?? null;
    testScriptLog = test.log || null;
    testScriptError = test.error;
    testResults = test.test_results;
  }

  // --- Persist env writes to the active environment ---
  // A script write preserves the var's existing classification: writing to a
  // key that is already a secret re-encrypts it rather than downgrading it to
  // plaintext. See writeEnvVarFromScript.
  const mergedEnvWrites: Record<string, string> = {
    ...(preScriptEnvWrites ?? {}),
    ...(postScriptEnvWrites ?? {}),
    ...(testScriptEnvWrites ?? {}),
  };
  if (input.environmentId && Object.keys(mergedEnvWrites).length > 0) {
    for (const [key, value] of Object.entries(mergedEnvWrites)) {
      try {
        await writeEnvVarFromScript(input.environmentId, key, value);
      } catch {
        // Swallow — don't fail the run because a script tried to write an
        // invalid key. The error lives in the script log if the caller needs
        // to debug.
      }
    }
  }

  // Top-level `error` is the HTTP transport error only — script errors now
  // live in their own columns so the UI can render them distinctly.
  const topLevelError = httpErrorMessage;

  const run = await querySingle<KapiRun>(
    `INSERT INTO kapi.runs
       (collection_id, request_id, folder_id, environment_id,
        resolved_method, resolved_url, resolved_headers, resolved_body,
        response_status, response_headers, response_body, response_time_ms,
        pre_script_log, post_script_log, test_script_log,
        pre_script_error, post_script_error, test_script_error,
        pre_script_env_writes, post_script_env_writes, test_script_env_writes,
        test_results, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     RETURNING *`,
    [
      input.collectionId,
      input.requestId,
      input.folderId,
      input.environmentId,
      method,
      url,
      JSON.stringify(redactHeaders(headers)),
      body,
      responseStatus,
      responseHeaders ? JSON.stringify(responseHeaders) : null,
      responseBody,
      elapsedMs,
      preScriptLog,
      postScriptLog,
      testScriptLog,
      preScriptError,
      postScriptError,
      testScriptError,
      preScriptEnvWrites ? JSON.stringify(preScriptEnvWrites) : null,
      postScriptEnvWrites ? JSON.stringify(postScriptEnvWrites) : null,
      testScriptEnvWrites ? JSON.stringify(testScriptEnvWrites) : null,
      testResults ? JSON.stringify(testResults) : null,
      topLevelError || null,
    ]
  );

  if (!run) throw new KapiError(500, 'Failed to record run');
  return run;
}

const HTTP_METHODS = new Set<KapiHttpMethod>([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);
function isHttpMethod(value: string): value is KapiHttpMethod {
  return HTTP_METHODS.has(value as KapiHttpMethod);
}

async function readCappedBody(
  stream: import('undici').Dispatcher.ResponseData['body']
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_CAPTURE) {
      chunks.push(buf.subarray(0, MAX_BODY_CAPTURE - (total - buf.length)));
      // drain the rest without buffering
      for await (const _ of stream) { /* drain */ }
      break;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function listRuns(
  collectionId: string,
  filters?: { request_id?: string; limit?: number }
): Promise<KapiRun[]> {
  const clauses: string[] = ['collection_id = $1'];
  const params: unknown[] = [collectionId];
  if (filters?.request_id) {
    clauses.push(`request_id = $${params.length + 1}`);
    params.push(filters.request_id);
  }
  const limit = Math.min(Math.max(filters?.limit ?? 50, 1), 500);
  params.push(limit);

  return query<KapiRun>(
    `SELECT id, collection_id, request_id, folder_id, environment_id,
            resolved_method, resolved_url, resolved_headers,
            response_status, response_time_ms, error, executed_at
     FROM kapi.runs
     WHERE ${clauses.join(' AND ')}
     ORDER BY executed_at DESC
     LIMIT $${params.length}`,
    params
  );
}

export async function getRun(id: string): Promise<KapiRun | null> {
  assertUuid(id, 'run id');
  return querySingle<KapiRun>(`SELECT * FROM kapi.runs WHERE id = $1`, [id]);
}
