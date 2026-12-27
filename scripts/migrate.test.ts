import { completeEmailFields, resolveEmailTag, type FieldValues } from '@inbox/schema';
import { afterEach, expect, test, vi } from 'vitest';
import { migrate } from './migrate';

const id = (n: number) => String(n).padStart(26, '0');
let n = 10;
const tag = { id: id(1), kind: 'tag', fields: completeEmailFields([], () => id(++n)) } as const;
const ids = resolveEmailTag(tag);
const options = { workspaceId: id(2), token: 'test-token', ids, baseUrl: 'http://127.0.0.1:8787' };
const field = ids.fields.textBody;
const body = 'Private \\*message\\* :\u200bentry\\{\\#id\\}';
const text = 'Private *message* :entry{#id}';

function entry(index: number, fields: FieldValues = {}) {
  return {
    id: id(index), revision: 'r1', tag_ids: [tag.id], file_ids: [] as string[], body,
    field_values: fields, archived_at: index === 3 ? '2026-01-02T03:04:05.000Z' : null,
  };
}

function server(entries = [entry(3)]) {
  const files = new Map<string, string>();
  const calls: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const hooks: { before?: (stage: string) => Response | undefined; after?: (stage: string) => void } = {};
  const base = options.baseUrl;
  const prefix = '/workspaces/' + options.workspaceId;
  let next = 100;
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const headers = new Headers(init.headers);
    const transfer = !path.startsWith(prefix);
    const input = !transfer && init.body ? JSON.parse(String(init.body)) : undefined;
    const file = path.split('/').at(-2)!;
    const current = entries.find(item => path.endsWith('/entries/' + item.id));
    const stage = path.startsWith('/upload/') ? 'upload' : path.startsWith('/download/') ? 'download'
      : path.endsWith('/upload-links') ? 'link' : path.endsWith('/download-links') ? 'download-link'
      : path.endsWith('/search') ? 'search' : path.endsWith('/tags/' + tag.id) ? 'tag'
      : init.method === 'GET' ? 'read' : input.field_values ? 'set' : 'clear';
    calls.push(stage);
    if (headers.get('authorization') !== (transfer ? null : 'Bearer test-token') ||
        (transfer && headers.get('x-miloa-transfer-token') !== 'transfer')) return new Response(null, { status: 401 });
    const override = hooks.before?.(stage);
    if (override) return override;
    function result() {
      if (stage === 'tag') return Response.json(tag);
      if (stage === 'search') {
        const page = Number(input.cursor ?? 0);
        return Response.json({
          entries: page === 0 ? [] : entries.slice(page - 1, page),
          next_cursor: page < entries.length ? String(page + 1) : null,
        });
      }
      if (stage === 'link') {
        const file_id = id(next++);
        return Response.json({ file_id, max_size: 65536, url: base + '/upload/' + file_id, token: 'transfer' });
      }
      if (stage === 'upload') {
        const key = path.slice('/upload/'.length);
        const data = Buffer.from(init.body as Uint8Array);
        files.set(key, data.toString());
        return Response.json({ id: key, status: 'ready', size: data.length });
      }
      if (stage === 'download-link') return Response.json({
        file_id: file, url: base + '/download/' + file, token: 'transfer', size: Buffer.byteLength(files.get(file)!),
      });
      if (stage === 'download') return new Response(files.get(path.slice('/download/'.length)));
      if (!current) return new Response(null, { status: 404 });
      if (stage === 'read') return Response.json(current);
      if (input.expected_revision !== current.revision) return Response.json({ error: 'entry_changed' }, { status: 409 });
      current.revision += 'x';
      current.body = input.body;
      current.field_values = { ...current.field_values, ...input.field_values };
      return Response.json({ entry: current, revision: current.revision });
    }
    const response = result();
    hooks.after?.(stage);
    return response;
  });
  vi.stubGlobal('fetch', fetch);
  return { entries, files, calls, hooks, log, fetch };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('preview scans empty and archived pages, compares both copies, and writes nothing', async () => {
  const both = entry(4, { [field]: { type: 'file', value: id(99) } });
  const { calls, files, fetch, log } = server([entry(3), both, { ...entry(5), body: '' }]);
  files.set(id(99), text);
  expect(await migrate(options)).toEqual({ would_migrate: 1, would_clear: 1, empty: 1 });
  expect(calls).toEqual(['tag', 'search', 'search', 'search', 'download-link', 'download', 'search']);
  for (const [url, init] of fetch.mock.calls) {
    expect(init.redirect).toBe('manual');
    if (url.endsWith('/search')) expect(JSON.parse(String(init.body))).toMatchObject({
      filter: { kind: 'has_tag', tag_id: ids.tagId }, archived: 'include',
    });
  }
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { id: id(3), code: 'would_migrate' }, { id: id(4), code: 'would_clear' },
  ]);
});

const apply = () => migrate({ ...options, apply: true });

test('reports an incompatible tag before scanning or writing entries', async () => {
  const { hooks, calls } = server();
  hooks.before = stage => stage === 'tag' ? Response.json({
    ...tag, fields: tag.fields.filter(item => item.field_id !== field),
  }) : undefined;
  await expect(apply()).rejects.toThrow('schema_mismatch');
  expect(calls).toEqual(['tag']);
});

test('assigns the file before clearing, keeps other fields and is idempotent', async () => {
  const original = entry(3, { [ids.fields.snippet]: { type: 'text', value: text } });
  const { calls, files, fetch } = server([original]);
  expect(await apply()).toEqual({ migrated: 1 });
  expect(calls).toEqual(['tag', 'search', 'search', 'link', 'upload', 'set', 'read', 'download-link', 'download', 'clear']);
  const at = (stage: string) => fetch.mock.calls[calls.indexOf(stage)]![1];
  expect(JSON.parse(String(at('link').body))).toEqual({ filename: 'body.txt', content_type: 'text/plain; charset=utf-8' });
  expect(at('upload').method).toBe('PUT');
  expect(at('set').method).toBe('PATCH');
  expect(JSON.parse(String(at('set').body))).toEqual({
    body, expected_revision: 'r1', field_values: { [field]: { type: 'file', value: id(100) } },
  });
  expect(JSON.parse(String(at('clear').body))).toEqual({ body: '', expected_revision: 'r1x' });
  expect(original.body).toBe('');
  expect(files.get(id(100))).toBe(text);
  expect(original.field_values[ids.fields.snippet]?.value).toBe(text);
  calls.length = 0;
  expect(await apply()).toEqual({ empty: 1 });
  expect(calls).toEqual(['tag', 'search', 'search']);
});

test.each(['link', 'upload', 'set', 'read', 'download-link', 'download', 'clear'])(
  'resumes after losing the %s response', async stage => {
    const { files, entries, calls, hooks, log } = server();
    const item = entries[0]!;
    hooks.after = call => { if (call === stage) throw new Error('private@example.com test-token'); };
    expect(await apply()).toEqual({ request_failed: 1 });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|test-token|message/i);
    expect(item.body).toBe(stage === 'clear' ? '' : body);
    const stored = item.field_values[field];
    hooks.after = undefined;
    calls.length = 0;
    await apply();
    if (stored) expect(calls).not.toContain('upload');
    expect(item.body).toBe('');
    expect(files.get(String(item.field_values[field]?.value))).toBe(text);
  });

test('reports notes, body attachments and mismatched files by ID without writing', async () => {
  const items = [
    { ...entry(3), body: body + '\n# Notes' },
    { ...entry(4), file_ids: [id(9)] },
    entry(5, { [field]: { type: 'file', value: id(8) } }),
    entry(6, { [ids.fields.snippet]: { type: 'text', value: 'different' } }),
  ];
  const { calls, files, log } = server(items);
  files.set(id(8), 'X' + text.slice(1));
  expect(await apply()).toEqual({ unrecognized: 3, mismatch: 1 });
  expect(calls).not.toContain('link');
  expect(calls).not.toContain('clear');
  expect(log.mock.calls.map(([line]) => JSON.parse(line).id)).toEqual(items.map(item => item.id));
});

test.each(['set', 'clear'])('a concurrent note before %s survives a conflict', async stage => {
  const { entries, hooks } = server();
  const item = entries[0]!;
  hooks.before = call => {
    if (call === stage) {
      item.body = '# My note';
      item.revision += 'edit';
    }
    return undefined;
  };
  expect(await apply()).toEqual({ http_409: 1 });
  expect(item.body).toBe('# My note');
  expect(await apply()).toEqual({ unrecognized: 1 });
});

test('does not clear a body when the server did not retain the field', async () => {
  const { entries, hooks, calls } = server();
  hooks.after = stage => { if (stage === 'set') entries[0]!.field_values = {}; };
  expect(await apply()).toEqual({ changed: 1 });
  expect(entries[0]!.body).toBe(body);
  expect(calls).not.toContain('clear');
});

test('retries throttled requests and refuses redirects', async () => {
  const { hooks, calls } = server();
  const statuses = [429, 503, 302];
  hooks.before = () => new Response(null, {
    status: statuses.shift(), headers: { 'Retry-After': '0', Location: '/elsewhere' },
  });
  await expect(apply()).rejects.toThrow('http_302');
  expect(calls).toEqual(['tag', 'tag', 'tag']);
});

test.each(['upload', 'download'])('uses a fresh single-use link after a throttled %s', async stage => {
  const { hooks, calls } = server();
  hooks.before = call => {
    if (call !== stage) return;
    hooks.before = undefined;
    return new Response(null, { status: 503, headers: { 'Retry-After': '0' } });
  };
  expect(await apply()).toEqual({ migrated: 1 });
  expect(calls.filter(call => call === (stage === 'upload' ? 'link' : 'download-link'))).toHaveLength(2);
});

test('a concurrent file change during verification prevents clearing the body', async () => {
  const { entries, hooks } = server();
  hooks.after = stage => {
    if (stage !== 'download') return;
    entries[0]!.field_values = {};
    entries[0]!.revision += 'edit';
  };
  expect(await apply()).toEqual({ http_409: 1 });
  expect(entries[0]!.body).toBe(body);
});
