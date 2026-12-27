import { setTimeout } from 'node:timers/promises';
import { resolveEmailTag, type EmailIds, type FieldValues, type Tag } from '@inbox/schema';
import { restoreText } from './legacy';

interface Entry {
  id: string;
  body: string;
  revision: string;
  tag_ids: string[];
  file_ids: string[];
  field_values: FieldValues;
}

interface Options {
  workspaceId: string;
  baseUrl?: string;
  token: string;
  ids: EmailIds;
  apply?: boolean;
}

class Failure extends Error {}

export function errorCode(error: unknown) {
  return error instanceof Failure ? error.message : 'request_failed';
}

async function request(send: () => Promise<Response>) {
  for (let attempt = 0; ; attempt++) {
    const response = await send();
    if (response.ok) return response;
    await response.body?.cancel();
    const status = response.status;
    if (status !== 429 && status !== 503) throw new Failure('http_' + status);
    const after = response.headers.get('Retry-After') ?? '';
    const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    if (attempt === 3 || delay > 2_147_483_647) throw new Failure('http_' + status);
    await setTimeout(Number.isFinite(delay) ? Math.max(0, delay) : 1000 * 2 ** attempt);
  }
}

export async function migrate({ workspaceId, baseUrl = 'https://api.miloa.io', token, ids, apply = false }: Options) {
  const base = new URL('/workspaces/' + encodeURIComponent(workspaceId), baseUrl).href;
  const field = ids.fields.textBody;
  async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await request(() => fetch(base + path, {
      method, redirect: 'manual', body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Miloa-Version': '2026-11-18', 'Content-Type': 'application/json' },
    }));
    return response.json();
  }

  async function upload(bytes: Buffer<ArrayBuffer>) {
    let fileId: string | undefined;
    const response = await request(async () => {
      const link = await api<{ file_id: string; max_size: number; url: string; token: string }>(
        '/files/upload-links', 'POST', { filename: 'body.txt', content_type: 'text/plain; charset=utf-8' },
      );
      if (bytes.length > link.max_size) throw new Failure('too_large');
      fileId = link.file_id;
      return fetch(link.url, {
        method: 'PUT', redirect: 'manual', headers: { 'x-miloa-transfer-token': link.token }, body: bytes,
      });
    });
    const file = await response.json();
    if (file.status !== 'ready' || !fileId || file.id !== fileId || file.size !== bytes.length) throw new Failure('upload_failed');
    return fileId;
  }

  async function verifyFile(id: string, bytes: Buffer) {
    const response = await request(async () => {
      const link = await api<{ file_id: string; url: string; token: string; size: number }>(
        '/files/' + id + '/download-links', 'POST',
      );
      if (link.file_id !== id || link.size !== bytes.length) throw new Failure('mismatch');
      return fetch(link.url, { redirect: 'manual', headers: { 'x-miloa-transfer-token': link.token } });
    });
    if (!bytes.equals(new Uint8Array(await response.arrayBuffer()))) throw new Failure('mismatch');
  }

  async function visit(entry: Entry) {
    if (!entry.tag_ids.includes(ids.tagId) || !entry.revision) throw new Failure('invalid_entry');
    if (entry.body === '') return 'empty';
    const snippet = entry.field_values[ids.fields.snippet];
    const text = restoreText(entry.body, snippet?.type === 'text' ? snippet.value : undefined);
    if (!text || entry.file_ids.length) return 'unrecognized';
    const bytes = Buffer.from(text);
    const path = '/entries/' + entry.id;
    const existing = entry.field_values[field];
    let revision = entry.revision;
    if (existing) {
      if (existing.type !== 'file') return 'mismatch';
      await verifyFile(existing.value, bytes);
      if (!apply) return 'would_clear';
    } else {
      if (!apply) return 'would_migrate';
      const file = await upload(bytes);
      // Only a replacement checks both metadata and body revisions. Keep the body intact until the field is verified.
      await api(path, 'PATCH', {
        expected_revision: revision, body: entry.body, field_values: { [field]: { type: 'file', value: file } },
      });
      const saved = await api<Entry>(path);
      const value = saved.field_values[field];
      if (saved.id !== entry.id || !saved.tag_ids.includes(ids.tagId) || saved.body !== entry.body ||
          !saved.revision || value?.type !== 'file' || value.value !== file) return 'changed';
      await verifyFile(file, bytes);
      revision = saved.revision;
    }
    await api(path, 'PATCH', { expected_revision: revision, body: '' });
    return 'migrated';
  }

  const tag = await api<Tag>('/tags/' + ids.tagId);
  try {
    resolveEmailTag(tag, ids);
  } catch {
    throw new Failure('schema_mismatch');
  }
  const counts: Record<string, number> = {};
  let cursor: string | null | undefined;
  do {
    const page: { entries: Entry[]; next_cursor: string | null } = await api('/entries/search', 'POST', {
      filter: { kind: 'has_tag', tag_id: ids.tagId }, archived: 'include', cursor,
    });
    for (const entry of page.entries) {
      if (!/^[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(entry.id)) throw new Failure('invalid_id');
      const code = await visit(entry).catch(errorCode);
      counts[code] = (counts[code] ?? 0) + 1;
      if (code !== 'empty') console.log(JSON.stringify({ id: entry.id, code }));
      if (['http_401', 'http_429', 'http_503'].includes(code)) throw new Failure(code);
    }
    cursor = page.next_cursor;
  } while (cursor !== null);
  return counts;
}
