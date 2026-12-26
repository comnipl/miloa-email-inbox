import type { EntryPage } from '@comnipl/miloa-plugin-contract';
import {
  criteria, decode, entries, received, summaryCriteria,
  type Mail, type Problem, type Query, type Source, type Thread,
} from './search';

export type Header = Omit<Mail, 'body'> & { body?: string };

export interface Row {
  key: string;
  thread?: Thread;
  latest: Header;
  members: Header[];
}

export function summarize(row: Row) {
  return {
    count: row.members.length,
    unread: row.members.some(member => !member.email.read),
    starred: row.members.some(member => member.email.starred),
    participants: [...new Set(row.members.flatMap(participants))],
  };
}

function participants({ email }: Header) {
  const sender = email.fromAddress || email.fromName;
  return [...(sender ? [sender] : []), ...(email.to ?? []), ...(email.cc ?? [])];
}

function header({ id, tags, archived, email }: Mail): Header {
  const { read, starred, receivedAt, subject, fromName, fromAddress, to, cc, account, threadId, snippet, attachments } = email;
  return {
    id, tags, archived,
    email: { read, starred, receivedAt, subject, fromName, fromAddress, to, cc, account, threadId, snippet, attachments },
  };
}

function key({ account, threadId }: Thread) {
  return JSON.stringify([account, threadId]);
}

interface Batch {
  rows: Row[];
  problems: Problem[];
}

export interface List {
  batches: Batch[];
  arrivals: Set<string>;
  loads: number;
  hasEarlier: boolean;
  seen: Set<string>;
  cursor: string | null;
}

async function complete(source: Source, rows: Row[], problems: Map<string, Problem>, holdAfter?: string) {
  const grouped = new Map<string, Map<string, Header>>();
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row.thread) continue;
    ids.add(row.thread.threadId);
    grouped.set(row.key, new Map([[row.latest.id, row.latest]]));
  }
  if (!ids.size) return;
  for await (const entry of entries(source, summaryCriteria(source, [...ids]))) {
    if (holdAfter && entry.created_at > holdAfter) continue;
    const mail = decode(entry, source.ids);
    if ('error' in mail) {
      const values = entry.field_values;
      const account = values[source.ids.fields.account];
      const thread = values[source.ids.fields.threadId];
      if (thread?.type === 'text' && grouped.has(key({
        account: account?.type === 'text' ? account.value : undefined, threadId: thread.value,
      }))) problems.set(mail.id, mail);
    } else if (mail.email.threadId) {
      const group = key({ account: mail.email.account, threadId: mail.email.threadId });
      grouped.get(group)?.set(mail.id, header(mail));
    }
  }
  for (const row of rows) {
    const members = grouped.get(row.key);
    if (members) row.members = [...members.values()];
  }
}

const WINDOW = 5;

export async function loadList(source: Source, query: Query, previous?: List, holdAfter?: string): Promise<List> {
  if (previous?.cursor === null) return previous;
  const params = { ...criteria(source, query), sort: received(source.ids), limit: 50 };
  const arrivals = new Set(previous?.arrivals);
  const seen = new Set(previous?.seen);
  const rows: Row[] = [];
  const problems = new Map<string, Problem>();
  let cursor: string | null | undefined = previous?.cursor;
  for (let page = 0; page < 4; page++) {
    const result: EntryPage = await source.search({ ...params, ...(cursor == null ? {} : { cursor }) });
    for (const entry of result.entries) {
      if (holdAfter && entry.created_at > holdAfter) {
        arrivals.add(entry.id);
        continue;
      }
      const mail = decode(entry, source.ids);
      if ('error' in mail) {
        problems.set(entry.id, mail);
        continue;
      }
      const { account, threadId } = mail.email;
      const thread = query.mode !== 'messages' && threadId ? { account, threadId } : undefined;
      const id = thread ? key(thread) : entry.id;
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push({ key: id, latest: mail, thread, members: [mail] });
    }
    cursor = result.next_cursor;
    if (cursor === null || rows.length >= 25) break;
  }
  await complete(source, rows, problems, holdAfter);
  const batches = previous?.batches ?? [];
  for (const batch of batches) {
    for (const problem of batch.problems) problems.delete(problem.id);
  }
  const next = rows.length || problems.size ? [...batches, { rows, problems: [...problems.values()] }] : batches;
  return {
    batches: next.slice(-WINDOW), arrivals, seen, cursor: cursor ?? null, loads: (previous?.loads ?? 0) + 1,
    hasEarlier: next.length > WINDOW || !!previous?.hasEarlier,
  };
}

export async function reloadList(source: Source, query: Query, depth: number, holdAfter?: string) {
  let list = await loadList(source, query, undefined, holdAfter);
  while (list.cursor !== null && list.loads < depth) list = await loadList(source, query, list, holdAfter);
  return list;
}
