import type { CountEntries, Entry, EntryPage, FilterNode, SearchEntries } from '@comnipl/miloa-plugin-contract';
import { decodeEmail, type Email, type EmailIds } from '@inbox/schema';

export interface Source {
  ids: EmailIds;
  baseFilter: FilterNode | null;
  search: (params: SearchEntries) => Promise<EntryPage>;
}

export interface Query {
  folder?: 'inbox' | 'archive' | 'all' | 'unread' | 'starred';
  account?: string;
  text?: string;
  in?: 'subject' | 'sender' | 'recipient' | 'snippet' | 'withoutRecipients';
  mode?: 'messages' | 'threads';
}

export interface Thread {
  account?: string;
  threadId: string;
}

export interface Problem {
  id: string;
  title: string;
  error: unknown;
}

export interface Mail {
  id: string;
  title: string;
  body: string;
  tags: readonly string[];
  archived: boolean;
  email: Email;
}

export function decode(entry: Entry, ids: EmailIds): Mail | Problem {
  const { id, title } = entry;
  try {
    const email = decodeEmail(entry.field_values, ids);
    return { id, title, body: entry.body, tags: entry.tag_ids, archived: entry.archived_at != null, email };
  } catch (error) {
    return { id, title, error };
  }
}

function text(field_id: string, value: string, operator: 'eq' | 'contains' = 'eq'): FilterNode {
  return { kind: 'field', field_id, operator, value: { type: 'text', value } };
}

function scope({ baseFilter, ids }: Source, conditions: FilterNode[], scan?: FilterNode): FilterNode {
  const tag: FilterNode = { kind: 'has_tag', tag_id: ids.tagId };
  const filters = baseFilter ? [baseFilter, ...conditions] : conditions;
  if (!scan) return { kind: 'and', conditions: [tag, ...filters] };
  // miloa probes each indexed conjunct on every scan step. Keep the broad Email tag
  // inside one OR branch so the View and account can still supply indexed candidates.
  const email: FilterNode = { kind: 'or', conditions: [{ kind: 'and', conditions: [tag, scan] }] };
  return filters.length ? { kind: 'and', conditions: [...filters, email] } : email;
}

function matches(ids: EmailIds, value: string, target: Query['in']): FilterNode {
  const f = ids.fields;
  const recipient = (field_id: string): FilterNode => ({
    kind: 'items', field_id, quantifier: 'any',
    condition: { kind: 'item', operator: 'contains', value: { type: 'text', value } },
  });
  const fields: Record<Exclude<Query['in'], undefined | 'withoutRecipients'>, FilterNode[]> = {
    subject: [{ kind: 'title', operator: 'contains', value }],
    sender: [text(f.fromAddress, value, 'contains'), text(f.fromName, value, 'contains')],
    recipient: [recipient(f.to), recipient(f.cc)],
    snippet: [text(f.snippet, value, 'contains')],
  };
  const conditions = target === 'withoutRecipients'
    ? [...fields.subject, ...fields.sender, ...fields.snippet]
    : target ? fields[target] : Object.values(fields).flat();
  return conditions.length === 1 ? conditions[0]! : { kind: 'or', conditions };
}

export function criteria(source: Source, query: Query): CountEntries {
  const { folder, account } = query;
  const f = source.ids.fields;
  const conditions: FilterNode[] = [];
  if (account !== undefined) conditions.push(text(f.account, account));
  if (folder === 'unread' || folder === 'starred') {
    const starred = folder === 'starred';
    conditions.push({
      kind: 'field', field_id: starred ? f.starred : f.read,
      operator: 'eq', value: { type: 'boolean', value: starred },
    });
  }
  const needle = query.text?.trim();
  const match = needle ? matches(source.ids, needle, query.in) : undefined;
  if (match && query.in === 'subject') conditions.push(match);
  const archived = folder === 'archive' ? 'only'
    : folder === 'all' || folder === 'starred' ? 'include' : 'exclude';
  return { filter: scope(source, conditions, query.in === 'subject' ? undefined : match), archived };
}

export function received(ids: EmailIds): SearchEntries['sort'] {
  return { by: { field_id: ids.fields.receivedAt }, order: 'desc' };
}

export function threadCriteria(source: Source, thread: Thread): SearchEntries {
  const f = source.ids.fields;
  const account: FilterNode = thread.account === undefined
    ? { kind: 'is_null', field_id: f.account } : text(f.account, thread.account);
  return { filter: scope(source, [account, text(f.threadId, thread.threadId)]), archived: 'include' };
}

export function summaryCriteria(source: Source, threads: readonly string[]): SearchEntries {
  const conditions = threads.map(id => text(source.ids.fields.threadId, id));
  return { filter: scope(source, [{ kind: 'or', conditions }]), archived: 'include' };
}

export async function* entries(source: Source, params: SearchEntries) {
  let cursor: string | null = null;
  do {
    const page: EntryPage = await source.search({ ...params, limit: 100, ...(cursor == null ? {} : { cursor }) });
    yield* page.entries;
    cursor = page.next_cursor;
  } while (cursor !== null);
}

export async function readThread(source: Source, thread: Thread) {
  const items: (Mail | Problem)[] = [];
  const params = { ...threadCriteria(source, thread), sort: received(source.ids) };
  for await (const entry of entries(source, params)) items.push(decode(entry, source.ids));
  return items.reverse();
}
