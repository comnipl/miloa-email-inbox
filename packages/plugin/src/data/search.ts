import type { CountEntries, Entry, EntryPage, FilterNode, SearchEntries } from '@comnipl/miloa-plugin-contract';
import { decodeEmail, type Email, type EmailIds } from '@inbox/schema';

export interface Source {
  ids: EmailIds;
  baseFilter: FilterNode | null;
  search: (params: SearchEntries) => Promise<EntryPage>;
}

export type SearchField = 'subject' | 'sender' | 'recipient' | 'snippet';
export const defaults: ReadonlySet<SearchField> = new Set(['subject', 'sender', 'snippet']);

export interface Query {
  folder?: 'inbox' | 'starred' | 'sent' | 'archive' | 'all';
  account?: string;
  text?: string;
  in?: ReadonlySet<SearchField>;
  unread?: boolean;
  starred?: boolean;
  attachments?: boolean;
  since?: string;
  before?: string;
  mode?: 'messages' | 'threads';
}

export interface Thread {
  account?: string;
  threadId: string;
}

export interface Problem {
  id: string;
  subject?: string;
  error: unknown;
}

export interface Mail {
  id: string;
  tags: readonly string[];
  archived: boolean;
  email: Email;
}

export function decode(entry: Entry, ids: EmailIds): Mail | Problem {
  const { id } = entry;
  try {
    const email = decodeEmail(entry.field_values, ids);
    return { id, tags: entry.tag_ids, archived: entry.archived_at != null, email };
  } catch (error) {
    const subject = entry.field_values[ids.fields.subject];
    return { id, subject: subject?.type === 'text' ? subject.value : undefined, error };
  }
}

function text(field_id: string, value: string, operator: 'eq' | 'contains' = 'eq'): FilterNode {
  return { kind: 'field', field_id, operator, value: { type: 'text', value } };
}

function scope({ baseFilter, ids }: Source, conditions: FilterNode[], scan?: FilterNode, scanArrays = false): FilterNode {
  const tag: FilterNode = { kind: 'has_tag', tag_id: ids.tagId };
  const filters = baseFilter ? [baseFilter, ...conditions] : conditions;
  if (!scan) return { kind: 'and', conditions: [tag, ...filters] };
  // Every scan step probes each indexed conjunct. Keep mailbox filters inside
  // the scan, leaving the host's View filter available for indexed candidates.
  // Scalar misses can skip the tag lookup. For expensive array scans, reject non-mail entries first.
  const checks = scanArrays ? [tag, ...conditions, scan] : [...conditions, scan, tag];
  const email: FilterNode = { kind: 'or', conditions: [{ kind: 'and', conditions: checks }] };
  return baseFilter ? { kind: 'and', conditions: [baseFilter, email] } : email;
}

function matches(ids: EmailIds, value: string, target = defaults): FilterNode {
  const f = ids.fields;
  const recipient = (field_id: string): FilterNode => ({
    kind: 'items', field_id, quantifier: 'any',
    condition: { kind: 'item', operator: 'contains', value: { type: 'text', value } },
  });
  const fields: Record<SearchField, FilterNode[]> = {
    subject: [text(f.subject, value, 'contains')],
    sender: [text(f.fromAddress, value, 'contains'), text(f.fromName, value, 'contains')],
    recipient: [recipient(f.to), recipient(f.cc)],
    snippet: [text(f.snippet, value, 'contains')],
  };
  const conditions = [...target].flatMap(field => fields[field]);
  return conditions.length === 1 ? conditions[0]! : { kind: 'or', conditions };
}

export function criteria(source: Source, query: Query): CountEntries {
  const { folder, account, since, before } = query;
  const f = source.ids.fields;
  const conditions: FilterNode[] = [];
  if (account !== undefined) conditions.push(text(f.account, account));
  if (query.unread) conditions.push({
    kind: 'field', field_id: f.read, operator: 'eq', value: { type: 'boolean', value: false },
  });
  if (query.starred || folder === 'starred') conditions.push({
    kind: 'field', field_id: f.starred, operator: 'eq', value: { type: 'boolean', value: true },
  });
  if (folder === 'sent') conditions.push({
    kind: 'field', field_id: f.direction, operator: 'eq',
    value: { type: 'enum', value: { variant_id: source.ids.direction.Outbound, field_values: {} } },
  });
  if (since) conditions.push({
    kind: 'field', field_id: f.receivedAt, operator: 'gte', value: { type: 'date_time', value: since },
  });
  if (before) conditions.push({
    kind: 'field', field_id: f.receivedAt, operator: 'lt', value: { type: 'date_time', value: before },
  });
  const scan: FilterNode[] = [];
  // The Worker stores [] for mail without attachments. Any item satisfies an empty conjunction.
  if (query.attachments) scan.push({
    kind: 'items', field_id: f.attachments, quantifier: 'any', condition: { kind: 'and', conditions: [] },
  });
  const needle = query.text?.trim();
  if (needle) scan.push(matches(source.ids, needle, query.in));
  const archived = folder === 'archive' ? 'only' : !folder || folder === 'inbox' ? 'exclude' : 'include';
  const check: FilterNode | undefined = scan.length > 1 ? { kind: 'and', conditions: scan } : scan[0];
  const scanArrays = query.attachments || query.in?.has('recipient');
  return { filter: scope(source, conditions, check, scanArrays), archived };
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
