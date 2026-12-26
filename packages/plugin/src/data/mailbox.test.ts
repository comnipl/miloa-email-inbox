import { expect, it, vi } from 'vitest';
import { Mailbox } from './mailbox';
import { ids, message, TestHost } from './testHost';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const thread = { account: 'home', threadId: 'thread' };

it('snapshots the whole visible thread across empty pages before any writes, with a shared limit', async () => {
  const host = new TestHost([
    ...Array.from({ length: 20 }, (_, i) => message(i, thread)),
    message(28, { ...thread, account: 'work' }),
    message(29, thread, { title: 'outside view' }),
  ], 2);
  host.empty.add(2);
  host.baseFilter = { kind: 'title', operator: 'contains', value: 'Subject' };
  const box = new Mailbox(host);
  const block = gate();
  host.beforeWrite = async () => {
    if (host.writes.length === 1) host.data.push(message(30, thread));
    await block.wait;
  };
  const pending = box.change(thread, { kind: 'archived', value: true });
  await vi.waitFor(() => expect(host.active).toBe(5));
  expect(host.pages).toHaveLength(11);
  const later = box.change({ id: '0' }, { kind: 'starred', value: true });
  const view = box.thread(thread);
  const stop = view.subscribe(vi.fn());
  await vi.waitFor(() => expect(view.snapshot().data).toHaveLength(21));
  expect(view.snapshot().data?.[0]).toMatchObject({ id: '0', archived: true });
  expect(view.snapshot().data?.at(-1)).toMatchObject({ id: '30', archived: false });
  expect(host.writes).toHaveLength(5);
  block.release();
  expect((await pending).failures).toEqual([]);
  expect((await later).succeeded).toEqual(['0']);
  expect(host.data[0]!.field_values[ids.fields.starred]?.value).toBe(true);
  stop();
  expect(host.peak).toBe(5);
  expect(host.data.filter(e => !e.archived_at).map(e => e.id)).toEqual(['28', '29', '30']);
});

it('aborts without editing when the target search fails on the second page', async () => {
  const host = new TestHost([message(1, thread), message(2, thread)], 1);
  const search = host.search.bind(host);
  host.search = async params => {
    if (params.cursor) throw new Error('interrupted');
    return search(params);
  };
  const box = new Mailbox(host);
  await expect(box.change(thread, { kind: 'delete' })).rejects.toThrow('interrupted');
  expect(host.writes).toEqual([]);
  expect(box.writing).toBe(false);
});

it('optimistically updates list and thread, rolls back only failed IDs and catches notifications during edits', async () => {
  const host = new TestHost([message(1, thread), message(2, thread), message(3, thread)], 1);
  const box = new Mailbox(host);
  const list = box.list({ mode: 'messages' });
  const detail = box.thread(thread);
  const badge = box.unread('home');
  const off = [list.subscribe(vi.fn()), detail.subscribe(vi.fn()), badge.subscribe(vi.fn())];
  const reads = () => list.snapshot().data?.batches.flatMap(b => b.rows.map(r => r.latest.email.read));
  const detailReads = () => detail.snapshot().data?.map(item => 'email' in item && item.email.read);
  await vi.waitFor(() => expect(reads()).toEqual([false, false, false]));
  expect(badge.snapshot().data).toBe(3);
  const block = gate();
  const fail = gate();
  host.fail.add('2');
  host.beforeWrite = id => id === '2' ? fail.wait : block.wait;
  const result = box.change(thread, { kind: 'read', value: true });
  await vi.waitFor(() => expect(reads()).toEqual([true, true, true]));
  expect(detailReads()).toEqual([true, true, true]);
  fail.release();
  await vi.waitFor(() => expect(detailReads()).toEqual([true, false, true]));
  expect(reads()).toEqual([true, false, true]);
  host.data.push(message(4, thread));
  box.refresh();
  expect(host.counts).toHaveLength(1);
  block.release();
  expect((await result).failures.map(f => f.id)).toEqual(['2']);
  await vi.waitFor(() => expect(reads()).toEqual([false, true, false, true]));
  expect(badge.snapshot().data).toBe(2);
  expect(detailReads()).toEqual([true, false, true, false]);
  off.forEach(stop => stop());
  box.refresh();
  expect(host.counts).toHaveLength(2);
});

it('applies the base filter and account to unread counts, and coalesces changes during a read', async () => {
  const host = new TestHost([
    message(1), message(2, { account: 'work' }), message(3, {}, { title: 'hidden' }),
    message(4, {}, { archived_at: 'archived' }),
  ]);
  host.baseFilter = { kind: 'title', operator: 'contains', value: 'Subject' };
  const box = new Mailbox(host);
  const badge = box.unread('home');
  const block = gate();
  const count = host.count.bind(host);
  host.count = async params => {
    const total = await count(params);
    await block.wait;
    return total;
  };
  const stop = badge.subscribe(vi.fn());
  host.data.push(message(5));
  box.refresh();
  box.refresh();
  block.release();
  await vi.waitFor(() => expect(badge.snapshot().data).toBe(2));
  expect(host.counts).toHaveLength(2);
  stop();
});

it('updates only requested fields and labels and uses delete for removal', async () => {
  const host = new TestHost([message(1, thread), message(2, thread)]);
  const box = new Mailbox(host);
  const target = { id: '1' };
  await box.change(target, { kind: 'tag', tagId: 'todo', value: true });
  await box.change(target, { kind: 'starred', value: true });
  expect(host.data[0]?.tag_ids).toEqual([ids.tagId, 'todo']);
  expect(host.data[0]?.field_values[ids.fields.starred]?.value).toBe(true);
  expect(host.data[1]?.field_values[ids.fields.starred]?.value).toBe(false);
  await box.change(target, { kind: 'tag', tagId: 'todo', value: false });
  expect(host.data[0]?.tag_ids).toEqual([ids.tagId]);
  await box.change(target, { kind: 'delete' });
  expect(host.data.map(entry => entry.id)).toEqual(['2']);
});

it('stops requesting more pages when the user leaves a thread', async () => {
  const host = new TestHost([message(1, thread), message(2, thread)], 1);
  const view = new Mailbox(host).thread(thread);
  const stop = view.subscribe(vi.fn());
  stop();
  await vi.waitFor(() => expect(view.snapshot().loading).toBe(false));
  expect(host.pages).toHaveLength(1);
});

it('keeps successful changes when a stale fetch finishes after a write and the refresh fails', async () => {
  const host = new TestHost([message(1, thread)]);
  const box = new Mailbox(host);
  const view = box.list({});
  const stop = view.subscribe(vi.fn());
  await vi.waitFor(() => expect(view.snapshot().loading).toBe(false));
  const block = gate();
  const search = host.search.bind(host);
  host.search = async params => {
    const result = await search(params);
    await block.wait;
    return result;
  };
  const stale = view.refresh();
  await box.change({ id: '1' }, { kind: 'starred', value: true });
  host.search = async () => { throw new Error('offline'); };
  block.release();
  await stale;
  expect(view.snapshot().error).toEqual(new Error('offline'));
  expect(view.snapshot().data?.batches[0]?.rows[0]?.latest.email.starred).toBe(true);
  stop();
});

it('shows the older failed member even if the latest was archived and the refresh fails', async () => {
  const host = new TestHost([message(1, thread), message(2, thread)]);
  const box = new Mailbox(host);
  const view = box.list({});
  const stop = view.subscribe(vi.fn());
  await vi.waitFor(() => expect(view.snapshot().loading).toBe(false));
  host.fail.add('1');
  host.beforeWrite = async () => {
    host.search = async () => { throw new Error('offline'); };
  };
  const result = await box.change(thread, { kind: 'archived', value: true });
  expect(result.succeeded).toEqual(['2']);
  expect(view.snapshot().data?.batches[0]?.rows[0]?.latest.id).toBe('1');
  stop();
});

it('retains the loaded depth after a write and notification and exposes a way back to the top', async () => {
  const host = new TestHost(Array.from({ length: 160 }, (_, i) => message(i)), 25);
  const box = new Mailbox(host);
  const view = box.list({});
  const stop = view.subscribe(vi.fn());
  const rows = () => view.snapshot().data?.batches.flatMap(batch => batch.rows);
  await vi.waitFor(() => expect(rows()).toHaveLength(25));
  await view.more();
  await view.more();
  await box.change({ id: '85' }, { kind: 'read', value: true });
  await vi.waitFor(() => expect(view.snapshot().loading).toBe(false));
  expect(rows()).toHaveLength(75);
  expect(rows()?.at(-1)?.latest.email.read).toBe(true);
  host.data.push(message(160));
  box.refresh();
  await vi.waitFor(() => expect(rows()?.[0]?.latest.id).toBe('160'));
  expect(rows()).toHaveLength(75);
  for (let i = 0; i < 3; i++) await view.more();
  expect(view.snapshot().data?.hasEarlier).toBe(true);
  expect(rows()).toHaveLength(125);
  await view.first();
  expect(view.snapshot().data?.hasEarlier).toBe(false);
  expect(rows()?.[0]?.latest.id).toBe('160');
  stop();
});

it('retains sparse search results reached after empty batches', async () => {
  const host = new TestHost([message(1)]);
  host.empty = new Set([1, 2, 3, 4, 6, 7, 8, 9]);
  const box = new Mailbox(host);
  const view = box.list({ text: 'Subject' });
  const stop = view.subscribe(vi.fn());
  await vi.waitFor(() => expect(view.snapshot().loading).toBe(false));
  await view.more();
  await box.change({ id: '1' }, { kind: 'starred', value: true });
  await vi.waitFor(() => expect(view.snapshot().loading).toBe(false));
  expect(view.snapshot().data?.batches[0]?.rows[0]?.latest.email.starred).toBe(true);
  expect(view.snapshot().data?.cursor).toBeNull();
  stop();
});

it('publishes each completed read when changes keep arriving faster than reads', async () => {
  vi.useFakeTimers();
  try {
    const host = new TestHost([message(1)]);
    const box = new Mailbox(host);
    const count = host.count.bind(host);
    host.count = async params => {
      const total = await count(params);
      await new Promise(resolve => setTimeout(resolve, 500));
      return total;
    };
    const view = box.unread();
    const stop = view.subscribe(vi.fn());
    const changes = setInterval(box.refresh, 50);
    await vi.advanceTimersByTimeAsync(400);
    host.data.push(message(2));
    await vi.advanceTimersByTimeAsync(100);
    expect(view.snapshot().data).toBe(1);
    await vi.advanceTimersByTimeAsync(900);
    expect(view.snapshot().data).toBe(2);
    clearInterval(changes);
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.counts).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('selects queued targets at request time and continues after a rejected command', async () => {
  const host = new TestHost([message(1, thread)]);
  const box = new Mailbox(host);
  const block = gate();
  host.beforeWrite = () => block.wait;
  const first = box.change({ id: '1' }, { kind: 'read', value: true });
  await vi.waitFor(() => expect(host.active).toBe(1));
  const invalid = box.change({ id: '1' }, { kind: 'tag', tagId: ids.tagId, value: false });
  const queued = box.change(thread, { kind: 'starred', value: true });
  await vi.waitFor(() => expect(host.pages).toHaveLength(1));
  host.data.push(message(2, thread));
  block.release();
  await first;
  await expect(invalid).rejects.toThrow('Email tag');
  expect((await queued).succeeded).toEqual(['1']);
  expect(host.data[0]?.field_values[ids.fields.starred]?.value).toBe(true);
  expect(host.data[1]?.field_values[ids.fields.starred]?.value).toBe(false);
  expect(box.writing).toBe(false);
});
