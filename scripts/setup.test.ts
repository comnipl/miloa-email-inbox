import { completeEmailFields, parseEmailIds, resolveEmailTag, type FieldDefinition } from '@inbox/schema';
import { afterEach, expect, test, vi } from 'vitest';
import { setupTag } from './setup';

const options = { workspaceId: 'workspace', token: 'test-token', baseUrl: 'http://localhost:8787' };
const url = options.baseUrl + '/workspaces/workspace/tags';
const tag = { id: 'id', kind: 'tag', name: 'Email', fields: [], revision: 'r1' };

afterEach(() => { vi.unstubAllGlobals(); });

test('creates once and prints stable IDs on the second run', async () => {
  const methods: string[] = [];
  const tags: unknown[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    expect(path).toBe(url);
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-token', 'Miloa-Version': '2026-11-18' });
    methods.push(init.method!);
    if (init.method === 'GET') return Response.json(tags);
    const body = JSON.parse(String(init.body));
    expect(body.name).toBe('Email');
    expect(body.fields).toHaveLength(22);
    expect(body.fields[1]).toMatchObject({ name: 'Subject', order: 1, configuration: { kind: 'text' } });
    expect(body.fields[2]).toMatchObject({ name: 'From Address', order: 2 });
    expect(body.derives).toEqual({ title_derive: [{ t: 'field', path: [body.fields[1].field_id] }] });
    expect(body.fields).toContainEqual(expect.objectContaining({
      name: 'Received At', configuration: { kind: 'date_time' }, is_required: true,
    }));
    tags.push({ ...tag, ...body });
    return Response.json(tags[0], { status: 201 });
  });
  const ids = await setupTag(options);
  expect(ids.tagId).toBe(tag.id);
  const all = [...Object.values(ids.fields), ...Object.values(ids.inlineAssets), ...Object.values(ids.direction)];
  expect(new Set(all).size).toBe(26);
  for (const id of all) expect(id).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
  expect(await setupTag(options)).toEqual(ids);
  expect(methods).toEqual(['GET', 'POST', 'GET']);
});

test('appends missing fields, retaining revisions, custom fields and nested IDs', async () => {
  const custom: FieldDefinition = {
    name: 'Custom', field_id: 'custom', order: 80, is_required: false, configuration: { kind: 'text' },
  };
  const nested = { ...custom, name: 'Content ID', field_id: 'cid' };
  const inline = {
    ...custom, name: 'Inline Assets', field_id: 'assets', order: 2,
    configuration: { kind: 'array', element: { kind: 'object', fields: [nested] } },
  };
  const current = { ...tag, name: 'Mail', fields: [inline, custom] };
  const api = vi.fn().mockResolvedValueOnce(Response.json([current])).mockImplementationOnce((path, init) => {
    expect(path).toBe(url + '/id');
    expect(init.method).toBe('PATCH');
    const { expected_revision, fields } = JSON.parse(init.body);
    expect(expected_revision).toBe('r1');
    expect(fields).toHaveLength(23);
    expect(fields[1]).toEqual(custom);
    expect(fields[2].order).toBe(81);
    expect(fields[0].configuration.element.fields[0]).toEqual(nested);
    return Response.json({ ...current, fields });
  });
  vi.stubGlobal('fetch', api);
  const ids = await setupTag({ ...options, tagId: current.id });
  expect(ids.fields.inlineAssets).toBe('assets');
  expect(ids.inlineAssets.contentId).toBe('cid');
});

test('does not write when selection or the existing schema is incompatible', async () => {
  const fields = completeEmailFields([], () => crypto.randomUUID());
  const read = fields.find(field => field.name === 'Read')!;
  for (const tags of [
    [tag, tag], [{ ...tag, kind: 'folder' }], [{ ...tag, fields: [read, read] }],
    [{ ...tag, fields: [{ ...read, configuration: { kind: 'text' } }] }],
    [{ ...tag, fields, computed: { [read.field_id]: {} } }],
  ]) {
    const api = vi.fn().mockResolvedValue(Response.json(tags));
    vi.stubGlobal('fetch', api);
    await expect(setupTag(options)).rejects.toThrow();
    expect(api).toHaveBeenCalledTimes(1);
  }
});

test('surfaces a stale revision without overwriting concurrent edits', async () => {
  const api = vi.fn()
    .mockResolvedValueOnce(Response.json([tag]))
    .mockResolvedValueOnce(Response.json({ error: 'tag_changed' }, { status: 409 }));
  vi.stubGlobal('fetch', api);
  await expect(setupTag(options)).rejects.toThrow('PATCH tags failed (HTTP 409)');
  expect(api).toHaveBeenCalledTimes(2);
});

function mappedTag() {
  let id = 0;
  const fields = completeEmailFields([], () => String(++id).padStart(26, '0'));
  const current = { ...tag, id: '01k9t4m6n8p0q2r4s6v8w0x2yc', kind: 'tag' as const, fields };
  return { current, ids: resolveEmailTag(current) };
}

test.each([{}, { title_derive: [{ t: 'text', v: 'Custom title' }] }])(
  'inserts Subject before From Address without changing existing derives (%#)', async derives => {
    const { current, ids } = mappedTag();
    const original = current.fields.filter(field => field.name !== 'Subject').map((field, order) => ({ ...field, order }));
    let stored = { ...current, fields: original, derives };
    const methods: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      methods.push(init.method!);
      if (init.method === 'GET') return Response.json([stored]);
      const patch = JSON.parse(String(init.body));
      expect(patch).not.toHaveProperty('derives');
      stored = { ...stored, fields: patch.fields };
      return Response.json(stored);
    });
    const result = await setupTag(options);
    expect(stored.fields).toEqual(current.fields.map(field =>
      field.name === 'Subject' ? { ...field, field_id: result.fields.subject } : field));
    expect(result.fields.fromAddress).toBe(ids.fields.fromAddress);
    expect(await setupTag(options)).toEqual(result);
    expect(methods).toEqual(['GET', 'PATCH', 'GET']);
  });

test('adds only Text Body to a 21-field tag and accepts the new IDs on subsequent runs', async () => {
  const { current, ids } = mappedTag();
  const previous = current.fields.filter(field => field.name !== 'Text Body');
  expect(() => parseEmailIds({ ...ids, fields: { ...ids.fields, textBody: undefined } })).toThrow();
  let stored = { ...current, fields: previous };
  const methods: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    methods.push(init.method!);
    if (init.method === 'GET') return Response.json([stored]);
    stored = { ...stored, fields: JSON.parse(String(init.body)).fields };
    return Response.json(stored);
  });
  const updated = await setupTag(options);
  expect(stored.fields).toEqual([...previous, expect.objectContaining({
    field_id: updated.fields.textBody, name: 'Text Body', is_required: false, configuration: { kind: 'file', extensions: [] },
  })]);
  expect(await setupTag(options)).toEqual(updated);
  expect(await setupTag({ ...options, savedIds: parseEmailIds(updated) })).toEqual(updated);
  expect(methods).toEqual(['GET', 'PATCH', 'GET', 'GET']);
});

test('uses saved IDs after tag, field, variant and inline asset renames without a write', async () => {
  const { current, ids } = mappedTag();
  const renamed = JSON.parse(JSON.stringify(current, (key, value) =>
    key === 'name' || key === 'label' ? 'new ' + value : value));
  const api = vi.fn().mockResolvedValue(Response.json([renamed, tag]));
  vi.stubGlobal('fetch', api);
  const savedIds = parseEmailIds(JSON.parse(JSON.stringify(ids)));
  expect(await setupTag({ ...options, savedIds })).toEqual(ids);
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'GET' }));
});

test('rejects missing, malformed or duplicate IDs and stops on stale saved IDs', async () => {
  const { current, ids } = mappedTag();
  expect(() => parseEmailIds({ ...ids, fields: { ...ids.fields, subject: undefined } })).toThrow();
  for (const read of [undefined, 'invalid', ids.fields.starred]) {
    expect(() => parseEmailIds({ ...ids, fields: { ...ids.fields, read } })).toThrow();
  }
  const api = vi.fn().mockResolvedValue(Response.json([{ ...current, fields: current.fields.slice(1) }]));
  vi.stubGlobal('fetch', api);
  await expect(setupTag({ ...options, savedIds: ids })).rejects.toThrow('Direction');
  expect(api).toHaveBeenCalledTimes(1);
});
