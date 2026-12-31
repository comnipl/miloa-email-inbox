import { describe, expect, it } from 'vitest';
import { emailBinding } from './binding';
import { editList, visibleList } from './changes';
import { loadList, summarize, type List } from './list';
import { readThread, type Query } from './search';
import { ids, message, tag, TestHost } from './testHost';

const rows = (list: List) => list.batches.flatMap(batch => batch.rows);
const subjects = async (host: TestHost, query: Query) =>
  rows(await loadList(host, query)).map(row => row.latest.email.subject);

describe('mail list', () => {
  it('keeps first match order across cursors, includes archived members and isolates accounts', async () => {
    const host = new TestHost([
      message(1, { threadId: 'A', fromAddress: 'old', to: ['me'] }, { archived_at: 'archived' }),
      message(2, { threadId: 'B' }),
      message(3, { threadId: 'C' }),
      message(4, { threadId: 'A', account: 'work' }),
      message(5, { threadId: 'A', read: true, fromAddress: 'new', cc: ['me'] }),
      message(6, { threadId: 'A', read: true, fromAddress: 'new' }),
      message(7, { threadId: 'B' }),
    ], 1);
    const first = await loadList(host, {});
    expect(rows(first).map(r => r.latest.id)).toEqual(['7', '6', '4']);
    expect(summarize(rows(first)[1]!)).toEqual({
      count: 3, participants: ['new', 'me', 'old'], starred: false, unread: true,
    });
    expect(summarize(rows(first)[2]!).count).toBe(1);
    const next = await loadList(host, {}, first);
    expect(rows(next).map(r => r.latest.id)).toEqual(['7', '6', '4', '3']);
    expect(next.cursor).toBeNull();
    expect(await subjects(host, { mode: 'messages', account: 'home' })).toEqual([
      'Subject 7', 'Subject 6', 'Subject 5', 'Subject 3',
    ]);
  });

  it('resumes an empty batch and follows empty pages even inside a summary and a thread', async () => {
    const host = new TestHost([message(1, { threadId: 'a' }), message(2, { threadId: 'a' })], 1);
    host.empty = new Set([1, 2, 3, 4, 5, 8, 11]);
    const first = await loadList(host, {});
    expect(rows(first)).toEqual([]);
    expect(first.cursor).not.toBeNull();
    expect(host.pages).toHaveLength(4);
    const second = await loadList(host, {}, first);
    expect(rows(second)[0]!.members).toHaveLength(2);
    expect(second.cursor).toBeNull();
    expect((await readThread(host, { threadId: 'a', account: 'home' })).map(m => m.id)).toEqual(['1', '2']);
  });

  it('keeps earlier matches through runs of empty batches', async () => {
    const host = new TestHost([message(1), message(2)], 1);
    host.empty = new Set(Array.from({ length: 27 }, (_, i) => i + 2));
    let list = await loadList(host, {});
    while (list.cursor) list = await loadList(host, {}, list);
    expect(rows(list).map(r => r.latest.id)).toEqual(['2', '1']);
  });

  it('limits retained batches without resurrecting an evicted thread', async () => {
    const host = new TestHost(Array.from({ length: 28 }, (_, i) =>
      message(i, { threadId: i === 0 ? '27' : String(i) })), 1);
    let list = await loadList(host, {});
    while (list.cursor) list = await loadList(host, {}, list);
    expect(list.batches).toHaveLength(5);
    expect(rows(list).map(row => row.latest.id)).toEqual(Array.from({ length: 19 }, (_, i) => String(19 - i)));
  });

  it('keeps malformed entries and separate unthreaded messages', async () => {
    const host = new TestHost([
      message(1), message(2), message(3, { read: false }, { field_values: {} }),
      message(4, { threadId: 'x' }),
      message(5, { threadId: 'x' }, {
        archived_at: 'archived', field_values: {
          ...message(5, { threadId: 'x' }).field_values, [ids.fields.starred]: { type: 'text', value: 'no' },
        },
      }),
    ]);
    const list = await loadList(host, {});
    expect(rows(list).map(r => r.latest.id)).toEqual(['4', '2', '1']);
    expect(list.batches[0]!.problems.map(p => p.id)).toEqual(['3', '5']);
    expect(list.batches[0]!.problems.map(p => p.subject)).toEqual([undefined, 'Subject 5']);
    expect(await readThread(host, { threadId: 'x', account: 'home' })).toMatchObject([
      { id: '4', email: { starred: false } }, { id: '5', error: expect.any(Error) },
    ]);
  });

  it('searches the subject independently of the entry title', async () => {
    const host = new TestHost([
      message(1, { subject: 'Travel plans' }, { title: 'Custom' }),
      message(2, { subject: 'Other' }, { title: 'Travel plans' }),
      message(3, { subject: undefined }, { title: 'Travel plans' }),
    ]);
    expect(await subjects(host, { text: 'travel' })).toEqual(['Travel plans']);
    expect(await subjects(host, { text: 'travel', in: new Set(['subject']) })).toEqual(['Travel plans']);
  });

  it('restricts folders and text search to Email and the view filter', async () => {
    const host = new TestHost([
      message(1, { fromAddress: 'foo@example.test' }),
      message(2, { read: true, fromName: 'FOO' }),
      message(3, { to: ['first', 'foo'] }),
      message(4, { cc: ['foo'], starred: true }),
      message(5, { snippet: 'a foo b' }),
      message(6, { subject: 'foo subject', starred: true }, { title: 'Custom', archived_at: 'archived' }),
      message(7, { snippet: 'foo' }, { tag_ids: [] }),
      message(8, { snippet: 'foo' }, { title: 'hidden' }),
    ]);
    host.baseFilter = { kind: 'or', conditions: [
      { kind: 'title', operator: 'contains', value: 'Subject' },
      { kind: 'title', operator: 'eq', value: 'Custom' },
    ] };
    expect(await subjects(host, { text: 'foo', folder: 'all', in: new Set(['sender', 'subject', 'snippet', 'recipient']) })).toEqual([
      'foo subject', 'Subject 5', 'Subject 4', 'Subject 3', 'Subject 2', 'Subject 1',
    ]);
    expect(await subjects(host, { text: 'foo' })).toEqual([
      'Subject 5', 'Subject 2', 'Subject 1',
    ]);
    expect(await subjects(host, { text: 'foo', in: new Set(['recipient']) })).toEqual(['Subject 4', 'Subject 3']);
    expect(await subjects(host, { text: 'foo', in: new Set(['sender']), unread: true })).toEqual(['Subject 1']);
    expect(await subjects(host, { folder: 'starred' })).toEqual(['foo subject', 'Subject 4']);
    expect(await subjects(host, { folder: 'archive' })).toEqual(['foo subject']);
    expect(await subjects(host, { text: 'unsearchable' })).toEqual([]);
  });
});

it('lists sent mail whether or not it is archived, and keeps its thread together', async () => {
  const host = new TestHost([
    message(1, { direction: 'Outbound', to: ['friend@example.test'], threadId: 'A' }, { archived_at: 'archived' }),
    message(2, { direction: 'Inbound', threadId: 'A' }),
    message(3, { direction: 'Outbound' }),
    message(4, { direction: 'Inbound' }, { archived_at: 'archived' }),
    message(5),
  ]);
  const list = await loadList(host, { folder: 'sent' });
  expect(rows(list).map(row => [row.latest.id, row.members.map(member => member.id).sort()])).toEqual([['3', ['3']], ['1', ['1', '2']]]);
  expect(await subjects(host, { folder: 'archive' })).toEqual(['Subject 4', 'Subject 1']);
});

it('drops received mail from Sent and restored mail from Archive before the next read', async () => {
  const sent = { direction: 'Outbound', starred: true, threadId: 'A' } as const;
  const host = new TestHost([
    message(1, sent, { archived_at: 'archived' }), message(2, sent, { archived_at: 'archived' }),
    message(3, { direction: 'Inbound', starred: true, threadId: 'A' }),
  ]);
  const latest = (list: List, query: Query) => rows(visibleList(list, query)).map(row => row.latest.id);
  const starred: Query = { folder: 'sent', starred: true };
  let list = await loadList(host, starred);
  expect(latest(list, starred)).toEqual(['2']);
  list = editList(list, { ids: new Set(['2']), change: { kind: 'starred', value: false } });
  expect(latest(list, starred)).toEqual(['1']);
  expect(latest(editList(list, { ids: new Set(['1']), change: { kind: 'delete' } }), starred)).toEqual([]);

  const archive: Query = { folder: 'archive', mode: 'messages' };
  list = editList(await loadList(host, archive), { ids: new Set(['1']), change: { kind: 'read', value: true } });
  expect(latest(list, archive)).toEqual(['2', '1']);
  expect(latest(editList(list, { ids: new Set(['2']), change: { kind: 'archived', value: false } }), archive)).toEqual(['1']);
});

it('binds by name, stores IDs in the draft and validates saved IDs even after renames', () => {
  const { draft } = emailBinding([tag], { layout: 'wide' });
  const renamed = { ...tag, name: 'Post', fields: tag.fields.map(field => ({ ...field, name: field.field_id })) };
  expect(draft).toMatchObject({ layout: 'wide', emailIds: ids });
  expect(emailBinding([renamed], draft).ids).toEqual(ids);
  expect(() => emailBinding([{ ...tag, id: 'other' }], draft)).toThrow();
  expect(() => emailBinding([tag, tag], null)).toThrow();
  expect(() => emailBinding([tag], { emailIds: {} })).toThrow();
});

it('reports a malformed message once across a summary and later list pages', async () => {
  const bad = message(1, { threadId: 'A' });
  const values = { ...bad.field_values };
  delete values[ids.fields.read];
  const host = new TestHost([
    { ...bad, field_values: values }, message(2), message(3), message(4), message(5, { threadId: 'A' }),
  ], 1);
  const list = await loadList(host, {}, await loadList(host, {}));
  expect(list.batches.flatMap(b => b.problems.map(p => p.id))).toEqual(['1']);
});

it('combines account, mailboxes, flags, nonempty files, [since, before) and any selected text fields', async () => {
  const base = { starred: true, attachments: [tag.id], cc: ['match'], account: 'work' };
  const host = new TestHost([
    message(1, base), message(2, base, { archived_at: 'yesterday' }),
    message(3, { ...base, cc: [], fromName: 'Match' }),
    message(4, { ...base, attachments: [] }), message(5, { ...base, attachments: undefined }),
    message(6, { ...base, account: 'other' }), message(7, { ...base, read: true }),
    message(8, { ...base, starred: false }), message(9, { ...base, cc: [], snippet: 'match' }),
    message(10, base),
  ]);
  const query: Query = {
    account: 'work', unread: true, attachments: true, starred: true,
    since: new Date(2000).toISOString(), before: new Date(10000).toISOString(),
    text: 'match', in: new Set(['recipient', 'sender']),
  };
  expect(await subjects(host, query)).toEqual(['Subject 3']);
  expect(await subjects(host, { ...query, folder: 'all' })).toEqual(['Subject 3', 'Subject 2']);
  expect(await subjects(host, { ...query, folder: 'starred', starred: false })).toEqual(['Subject 3', 'Subject 2']);
  expect(await subjects(host, { ...query, in: undefined })).toEqual(['Subject 9', 'Subject 3']);
});
