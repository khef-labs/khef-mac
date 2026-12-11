import { randomUUID } from 'node:crypto';
import { query, querySingle, getClient } from '../../db/client';
import { KapiError } from './folders';
import { assertSubfolderInFolder } from './subfolders';
import { encryptSecretB64, isSecretKeyConfigured } from './secrets';
import type {
  KapiAuthConfig,
  KapiBodyLanguage,
  KapiBodyType,
  KapiHttpMethod,
  KapiKeyValue,
  KapiRequest,
  KapiScriptLanguage,
} from './types';

const METHODS: readonly KapiHttpMethod[] = [
  'GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS',
];
const BODY_TYPES: readonly KapiBodyType[] = [
  'none', 'raw', 'form-data', 'x-www-form', 'binary', 'graphql',
];
const BODY_LANGUAGES: readonly KapiBodyLanguage[] = [
  'json', 'xml', 'text', 'graphql', 'html', 'yaml',
];
const SCRIPT_LANGUAGES: readonly KapiScriptLanguage[] = ['javascript', 'shell'];

export interface CreateRequestInput {
  folder_id: string;
  subfolder_id?: string | null;
  name: string;
  method: KapiHttpMethod;
  path?: string;
  query_params?: KapiKeyValue[];
  headers?: KapiKeyValue[];
  body_type?: KapiBodyType;
  body_content?: string;
  body_language?: KapiBodyLanguage;
  auth_override?: KapiAuthConfig | null;
  pre_script_content?: string;
  pre_script_language?: KapiScriptLanguage;
  post_script_content?: string;
  post_script_language?: KapiScriptLanguage;
  test_script_content?: string;
  test_script_language?: KapiScriptLanguage;
  order_index?: number;
}

export interface UpdateRequestInput {
  subfolder_id?: string | null;
  name?: string;
  method?: KapiHttpMethod;
  path?: string;
  query_params?: KapiKeyValue[];
  headers?: KapiKeyValue[];
  body_type?: KapiBodyType;
  body_content?: string;
  body_language?: KapiBodyLanguage;
  auth_override?: KapiAuthConfig | null;
  pre_script_content?: string;
  pre_script_language?: KapiScriptLanguage;
  post_script_content?: string;
  post_script_language?: KapiScriptLanguage;
  test_script_content?: string;
  test_script_language?: KapiScriptLanguage;
  order_index?: number;
}

function validateMethod(method: string): asserts method is KapiHttpMethod {
  if (!METHODS.includes(method as KapiHttpMethod)) {
    throw new KapiError(400, `Invalid method: "${method}"`);
  }
}

function validateBodyType(bodyType: string): asserts bodyType is KapiBodyType {
  if (!BODY_TYPES.includes(bodyType as KapiBodyType)) {
    throw new KapiError(400, `Invalid body_type: "${bodyType}"`);
  }
}

function validateBodyLanguage(lang: string): asserts lang is KapiBodyLanguage {
  if (!BODY_LANGUAGES.includes(lang as KapiBodyLanguage)) {
    throw new KapiError(400, `Invalid body_language: "${lang}"`);
  }
}

function validateScriptLanguage(
  lang: string,
  label: 'pre_script_language' | 'post_script_language' | 'test_script_language'
): asserts lang is KapiScriptLanguage {
  if (!SCRIPT_LANGUAGES.includes(lang as KapiScriptLanguage)) {
    throw new KapiError(400, `Invalid ${label}: "${lang}"`);
  }
}

/**
 * Prepare an incoming header array for storage on the request row.
 *
 * Secret headers are encrypted at rest, mirroring env vars but adapted to the
 * whole-array replace: `kapi.requests.headers` is one JSONB column overwritten
 * on every save, and the client never receives a secret's plaintext (it sees it
 * masked). So on update we must preserve an existing secret's ciphertext when
 * the client sends the entry back with no new value.
 *
 * Per-entry rules:
 *  - new secret (is_secret, non-empty value)      → encrypt value, null plaintext
 *  - existing secret sent back masked (empty value, id matches a stored secret)
 *                                                  → keep the stored ciphertext
 *  - non-secret                                    → store plaintext (as before)
 *
 * Every entry gets a stable `id` (minted here if absent) so the next update can
 * re-associate a masked row with its ciphertext.
 */
function prepareHeadersForStore(
  incoming: KapiKeyValue[] | undefined,
  existing: KapiKeyValue[]
): KapiKeyValue[] {
  if (!incoming) return existing;

  const existingById = new Map<string, KapiKeyValue>();
  for (const h of existing) {
    if (h.id) existingById.set(h.id, h);
  }

  const wantsSecret = incoming.some((h) => h.is_secret);
  if (wantsSecret && !isSecretKeyConfigured()) {
    throw new KapiError(
      500,
      'Cannot store secret header — KAPI_SECRET_KEY is not configured. Generate one with: openssl rand -base64 32'
    );
  }

  return incoming.map((h) => {
    const id = h.id ?? randomUUID();
    if (!h.is_secret) {
      // Plain header — drop any stale ciphertext, keep the typed value.
      return { key: h.key, value: h.value ?? '', enabled: h.enabled, id };
    }

    const prior = existingById.get(id);
    const newValue = h.value ?? '';
    if (newValue) {
      // Newly typed (or changed) secret — encrypt it.
      return {
        key: h.key,
        value: '',
        enabled: h.enabled,
        id,
        is_secret: true,
        secret_ciphertext: encryptSecretB64(newValue),
      };
    }
    if (prior?.is_secret && prior.secret_ciphertext) {
      // Masked round-trip — preserve the stored ciphertext.
      return {
        key: h.key,
        value: '',
        enabled: h.enabled,
        id,
        is_secret: true,
        secret_ciphertext: prior.secret_ciphertext,
      };
    }
    // Marked secret but no value and nothing stored — treat as an empty secret.
    return {
      key: h.key,
      value: '',
      enabled: h.enabled,
      id,
      is_secret: true,
      secret_ciphertext: encryptSecretB64(''),
    };
  });
}

/**
 * Strip secret material before returning headers to any client: remove the
 * ciphertext and blank the value for secret entries. The `is_secret` flag and
 * stable `id` are kept so the UI can render the lock and round-trip the entry.
 */
function redactHeadersForRead(headers: KapiKeyValue[] | undefined): KapiKeyValue[] {
  if (!headers) return [];
  return headers.map((h) => {
    if (h.is_secret) {
      return { key: h.key, value: '', enabled: h.enabled, id: h.id, is_secret: true };
    }
    // Non-secret: also surface the id so the client round-trips it.
    return { key: h.key, value: h.value ?? '', enabled: h.enabled, id: h.id };
  });
}

/** Apply the read-redaction to a request row's headers in place. */
function redactRequestRow(row: KapiRequest): KapiRequest {
  return { ...row, headers: redactHeadersForRead(row.headers) };
}

export async function listRequests(folderId: string): Promise<KapiRequest[]> {
  const rows = await query<KapiRequest>(
    `SELECT * FROM kapi.requests
     WHERE folder_id = $1
     ORDER BY order_index, created_at`,
    [folderId]
  );
  return rows.map(redactRequestRow);
}

/**
 * Client-facing single fetch — secret header values are blanked and ciphertext
 * stripped. The runner must NOT use this; it needs the raw ciphertext to decrypt
 * (see getRequestRawById).
 */
export async function getRequestById(id: string): Promise<KapiRequest | null> {
  const row = await querySingle<KapiRequest>(
    `SELECT * FROM kapi.requests WHERE id = $1`,
    [id]
  );
  return row ? redactRequestRow(row) : null;
}

/**
 * Runner-only fetch that returns headers with their secret_ciphertext intact so
 * the runner can decrypt secret header values before sending. Mirrors the
 * env-var split (resolveEnvValues is the runner-only decrypt path). Never return
 * this shape to a client.
 */
export async function getRequestRawById(id: string): Promise<KapiRequest | null> {
  return querySingle<KapiRequest>(`SELECT * FROM kapi.requests WHERE id = $1`, [id]);
}

/** Copy stored configuration server-side so redacted secret headers survive. */
export async function duplicateRequest(id: string): Promise<KapiRequest> {
  const row = await querySingle<KapiRequest>(`INSERT INTO kapi.requests
    (folder_id,subfolder_id,name,method,path,query_params,headers,body_type,body_content,body_language,auth_override,
     pre_script_content,pre_script_language,post_script_content,post_script_language,test_script_content,test_script_language,order_index)
    SELECT folder_id,subfolder_id,name || ' (copy)',method,path,query_params,headers,body_type,body_content,body_language,auth_override,
     pre_script_content,pre_script_language,post_script_content,post_script_language,test_script_content,test_script_language,
     (SELECT COALESCE(MAX(r.order_index),-1)+1 FROM kapi.requests r WHERE r.folder_id=source.folder_id)
    FROM kapi.requests source WHERE id=$1 RETURNING *`, [id]);
  if (!row) throw new KapiError(404, 'Request not found');
  return redactRequestRow(row);
}

export async function createRequest(input: CreateRequestInput): Promise<KapiRequest> {
  if (!input.name?.trim()) throw new KapiError(400, 'name is required');
  if (input.subfolder_id) await assertSubfolderInFolder(input.subfolder_id, input.folder_id);
  validateMethod(input.method);
  if (input.body_type) validateBodyType(input.body_type);
  if (input.body_language) validateBodyLanguage(input.body_language);

  if (input.pre_script_language) {
    validateScriptLanguage(input.pre_script_language, 'pre_script_language');
  }
  if (input.post_script_language) {
    validateScriptLanguage(input.post_script_language, 'post_script_language');
  }
  if (input.test_script_language) {
    validateScriptLanguage(input.test_script_language, 'test_script_language');
  }

  const storedHeaders = prepareHeadersForStore(input.headers, []);

  const row = await querySingle<KapiRequest>(
    `INSERT INTO kapi.requests
       (folder_id, subfolder_id, name, method, path, query_params, headers,
        body_type, body_content, body_language, auth_override,
        pre_script_content, pre_script_language,
        post_script_content, post_script_language,
        test_script_content, test_script_language,
        order_index)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     RETURNING *`,
    [
      input.folder_id,
      input.subfolder_id ?? null,
      input.name,
      input.method,
      input.path ?? '',
      JSON.stringify(input.query_params ?? []),
      JSON.stringify(storedHeaders),
      input.body_type ?? 'none',
      input.body_content ?? '',
      input.body_language ?? 'text',
      input.auth_override ? JSON.stringify(input.auth_override) : null,
      input.pre_script_content ?? '',
      input.pre_script_language ?? 'javascript',
      input.post_script_content ?? '',
      input.post_script_language ?? 'javascript',
      input.test_script_content ?? '',
      input.test_script_language ?? 'javascript',
      input.order_index ?? 0,
    ]
  );
  if (!row) throw new KapiError(500, 'Failed to create request');
  return redactRequestRow(row);
}

export async function updateRequest(
  id: string,
  input: UpdateRequestInput
): Promise<KapiRequest> {
  // Raw fetch: we need the existing secret ciphertext to preserve it when the
  // client sends a secret header back masked (empty value).
  const existing = await getRequestRawById(id);
  if (!existing) throw new KapiError(404, 'Request not found');
  if (input.subfolder_id) await assertSubfolderInFolder(input.subfolder_id, existing.folder_id);

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const updates: string[] = [];
    const values: unknown[] = [];
    let idx = 1;
    const push = (col: string, value: unknown) => {
      updates.push(`${col} = $${idx++}`);
      values.push(value);
    };

    if (input.subfolder_id !== undefined) push('subfolder_id', input.subfolder_id);
    if (input.name !== undefined) push('name', input.name);
    if (input.method !== undefined) {
      validateMethod(input.method);
      push('method', input.method);
    }
    if (input.path !== undefined) push('path', input.path);
    if (input.query_params !== undefined) push('query_params', JSON.stringify(input.query_params));
    if (input.headers !== undefined) {
      const storedHeaders = prepareHeadersForStore(input.headers, existing.headers);
      push('headers', JSON.stringify(storedHeaders));
    }
    if (input.body_type !== undefined) {
      validateBodyType(input.body_type);
      push('body_type', input.body_type);
    }
    if (input.body_content !== undefined) push('body_content', input.body_content);
    if (input.body_language !== undefined) {
      validateBodyLanguage(input.body_language);
      push('body_language', input.body_language);
    }
    if (input.auth_override !== undefined) {
      push('auth_override', input.auth_override ? JSON.stringify(input.auth_override) : null);
    }
    if (input.pre_script_content !== undefined) {
      push('pre_script_content', input.pre_script_content);
    }
    if (input.pre_script_language !== undefined) {
      validateScriptLanguage(input.pre_script_language, 'pre_script_language');
      push('pre_script_language', input.pre_script_language);
    }
    if (input.post_script_content !== undefined) {
      push('post_script_content', input.post_script_content);
    }
    if (input.post_script_language !== undefined) {
      validateScriptLanguage(input.post_script_language, 'post_script_language');
      push('post_script_language', input.post_script_language);
    }
    if (input.test_script_content !== undefined) {
      push('test_script_content', input.test_script_content);
    }
    if (input.test_script_language !== undefined) {
      validateScriptLanguage(input.test_script_language, 'test_script_language');
      push('test_script_language', input.test_script_language);
    }
    if (input.order_index !== undefined) push('order_index', input.order_index);

    if (updates.length === 0) {
      await client.query('ROLLBACK');
      return redactRequestRow(existing);
    }

    values.push(id);
    const result = await client.query<KapiRequest>(
      `UPDATE kapi.requests SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );
    await client.query('COMMIT');
    return redactRequestRow(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function deleteRequest(id: string): Promise<void> {
  const result = await query<{ id: string }>(
    `DELETE FROM kapi.requests WHERE id = $1 RETURNING id`,
    [id]
  );
  if (result.length === 0) throw new KapiError(404, 'Request not found');
}
