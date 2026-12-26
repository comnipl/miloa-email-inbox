import { resolveEmailTag, type EmailIds, type FieldValues, type Tag } from '@inbox/schema';
import { fieldText } from './entry';
import type { Env } from './index';
import type { Identity } from './ledger';
import type { MailPart } from './parseMail';

type Stage = 'config' | 'schema' | 'raw' | 'link' | 'put' | 'create' | 'search' | 'archive' | 'reimport' | 'cleanup' | 'internal';
type Kind = 'pause' | 'retry' | 'wait' | 'reject';
type Problem = {
  error?: string;
  retry_after?: number;
  problem?: { code: string; fault?: string; file_id?: string };
};

export const errorName = (error: unknown) => error instanceof Error ? error.name : 'unknown';

export class Failure extends Error {
  constructor(
    readonly stage: Stage, readonly kind: Kind, readonly code: string,
    readonly status?: number, readonly until?: number, readonly fileId?: string,
  ) {
    super(code);
  }

  get refused() {
    return this.status !== undefined && this.status >= 400 && this.status < 500 && this.status !== 408;
  }

  report(id?: number) {
    return JSON.stringify({ stage: this.stage, status: this.status, code: this.code, id });
  }
}

function classify(stage: Stage, response: Response, data: Problem) {
  const status = response.status;
  const problem = data.error === 'entry_rejected' ? data.problem : undefined;
  const detail = problem?.code === 'invalid_value' ? problem.fault : problem?.code;
  const code = detail ?? data.error ?? 'http_error';
  const safeCode = /^[a-z_]{1,64}$/.test(code) ? code : 'http_error';
  if (status === 429 || status === 503) {
    const header = response.headers.get('Retry-After');
    const time = header && /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header ?? '');
    const until = Number.isFinite(time) ? time :
      typeof data.retry_after === 'number' ? Date.now() + data.retry_after * 1000 : undefined;
    return new Failure(stage, 'wait', safeCode, status,
      until === undefined ? undefined : Math.min(Math.max(until, Date.now() + 1000), Date.now() + 86_400_000));
  }
  if (stage === 'reimport' && (status === 403 || status === 409 || (status === 400 && code === 'unknown_field'))) {
    return new Failure(stage, status === 409 && code === 'entry_changed' ? 'retry' : 'reject', safeCode, status);
  }
  if (status >= 500 || status === 408 || (stage === 'put' && status === 404)) {
    return new Failure(stage, 'retry', safeCode, status);
  }
  if (code === 'file_missing' || code === 'file_not_ready') {
    return new Failure(stage, 'retry', safeCode, status, undefined, problem?.file_id);
  }
  if ([401, 403, 404].includes(status) || [
    'unsupported_version', 'search_rejected', 'unknown_tag', 'folder_tag', 'derive_conflict',
    'missing_required', 'type_mismatch', 'unknown_field', 'unknown_variant',
  ].includes(code)) return new Failure(stage, 'pause', safeCode, status);
  return new Failure(stage, status >= 400 ? 'reject' : 'retry', safeCode, status);
}

async function request<T>(stage: Stage, url: string, init: RequestInit): Promise<T> {
  try {
    const response = await fetch(url, {
      ...init, redirect: 'manual', signal: AbortSignal.timeout(stage === 'put' ? 120_000 : 60_000),
    });
    if (!response.ok) {
      const data = await response.json<Problem>().catch(() => null);
      throw classify(stage, response, data ?? {});
    }
    return await response.json<T>();
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(stage, 'retry', 'request_failed');
  }
}

export class Miloa {
  private readonly base: string;
  private readonly headers: Record<string, string>;

  constructor(env: Env, private readonly ids: EmailIds) {
    if (!env.MILOA_TOKEN || !/^[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(env.MILOA_WORKSPACE_ID)) {
      throw new Failure('config', 'pause', 'invalid_config');
    }
    this.base = new URL('/workspaces/' + encodeURIComponent(env.MILOA_WORKSPACE_ID),
      env.MILOA_API_URL ?? 'https://api.miloa.io').href;
    this.headers = {
      Authorization: 'Bearer ' + env.MILOA_TOKEN, 'Miloa-Version': '2026-11-18', 'Content-Type': 'application/json',
    };
  }

  async checkSchema() {
    const tag = await request<Tag>('schema', this.base + '/tags/' + this.ids.tagId, { headers: this.headers });
    try {
      resolveEmailTag(tag, this.ids);
    } catch {
      throw new Failure('schema', 'pause', 'schema_mismatch');
    }
  }

  async upload(part: MailPart, remember: (file: string) => void, forget: (file: string) => void) {
    const link = await request<{ url: string; token: string; file_id: string; max_size: number }>(
      'link', this.base + '/files/upload-links', {
        method: 'POST', headers: this.headers,
        body: JSON.stringify({ filename: part.filename, content_type: part.contentType }),
      },
    );
    if (part.bytes.byteLength > link.max_size) return;
    // A lost PUT response can leave a ready file. Entry validation rejects a missing or unfinished ID.
    remember(link.file_id);
    try {
      const uploaded = await request<{ status: string }>('put', link.url, {
        method: 'PUT', headers: { 'x-miloa-transfer-token': link.token }, body: part.bytes,
      });
      if (uploaded.status !== 'ready') throw new Failure('put', 'retry', 'upload_pending');
      return link.file_id;
    } catch (error) {
      if (error instanceof Failure && error.status !== undefined) forget(link.file_id);
      if (error instanceof Failure && (error.status === 400 || error.status === 413)) return;
      throw error;
    }
  }

  async search(identity: Identity, receivedAt: number) {
    const { tagId, fields } = this.ids;
    const eq = (field_id: string, type: string, value: string) =>
      ({ kind: 'field', field_id, operator: 'eq', value: { type, value } });
    const filter = { kind: 'and', conditions: [
      { kind: 'has_tag', tag_id: tagId },
      eq(fields.account, 'text', fieldText(identity.account)),
      eq(fields.receivedAt, 'date_time', new Date(receivedAt).toISOString()),
      eq(fields.messageId, 'text', fieldText(identity.message_id)),
    ] };
    let cursor: string | null | undefined;
    do {
      const page: { entries: { id: string }[]; next_cursor: string | null } = await request('search',
        this.base + '/entries/search', {
          method: 'POST', headers: this.headers,
          body: JSON.stringify({ filter, archived: 'include', include_deleted: true, cursor }),
        });
      if (page.entries[0]) return page.entries[0].id;
      cursor = page.next_cursor;
    } while (cursor !== null);
  }

  create(entry: { title: string; body: string; tag_ids: string[]; field_values: FieldValues }) {
    return request<{ id: string }>('create', this.base + '/entries', {
      method: 'POST', headers: this.headers, body: JSON.stringify(entry),
    });
  }

  read(id: string) {
    return request<{ id: string; revision: string; tag_ids: string[]; field_values: FieldValues }>(
      'reimport', this.base + '/entries/' + id, { headers: this.headers },
    );
  }

  replaceBody(id: string, revision: string, body: string) {
    return request('reimport', this.base + '/entries/' + id + '/body', {
      method: 'PUT', headers: this.headers, body: JSON.stringify({ body, expected_revision: revision }),
    });
  }

  replaceContentFields(id: string, values: FieldValues) {
    const fields = this.ids.fields;
    const keys = [fields.snippet, fields.htmlBody, fields.attachments, fields.inlineAssets, fields.rawEml, fields.importWarnings];
    const field_values = Object.fromEntries(keys.map(key => [key, values[key] ?? null]));
    return request('reimport', this.base + '/entries/' + id, {
      method: 'PATCH', headers: this.headers, body: JSON.stringify({ field_values }),
    });
  }

  archive(id: string) {
    return request('archive', this.base + '/entries/' + id, {
      method: 'PATCH', headers: this.headers, body: JSON.stringify({ archived: true }),
    });
  }

  async warn(id: string, code: string) {
    const url = this.base + '/entries/' + id;
    const entry = await request<{ field_values: FieldValues }>('archive', url, { headers: this.headers });
    const field = this.ids.fields.importWarnings;
    const previous = entry.field_values[field];
    const value = (previous?.type === 'text' ? previous.value + '\n' : '') + 'Archive failed: ' + code;
    await request('archive', url, {
      method: 'PATCH', headers: this.headers,
      body: JSON.stringify({ field_values: { [field]: { type: 'text', value } } }),
    });
  }
}
