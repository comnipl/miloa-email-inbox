import type { UpdateEntry } from '@comnipl/miloa-plugin-contract';
import type { EmailIds } from '@inbox/schema';
import type { List, Row } from './list';
import { defaults, entries, threadCriteria, type Mail, type Problem, type Query, type Source, type Thread } from './search';

export type Change =
  | { kind: 'read' | 'starred' | 'archived'; value: boolean }
  | { kind: 'tag'; tagId: string; value: boolean }
  | { kind: 'delete' };

export type Target = Thread | { id: string };

export interface Edit {
  ids: Set<string>;
  change: Change;
}

export interface Writer {
  update: (id: string, update: UpdateEntry) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
}

function patch(ids: EmailIds, change: Change): UpdateEntry | null {
  switch (change.kind) {
    case 'read':
    case 'starred':
      return { field_values: { [ids.fields[change.kind]]: { type: 'boolean', value: change.value } } };
    case 'archived':
      return { archived: change.value };
    case 'tag':
      if (change.tagId === ids.tagId) throw new Error('The Email tag is not a label');
      return change.value ? { add_tag_ids: [change.tagId] } : { remove_tag_ids: [change.tagId] };
    case 'delete':
      return null;
  }
}

export async function prepare(source: Source, targets: Target | readonly Target[], change: Change) {
  const update = patch(source.ids, change);
  const ids = new Set<string>();
  for (const target of Array.isArray(targets) ? targets : [targets]) {
    if ('id' in target) {
      ids.add(target.id);
      continue;
    }
    const newestCreatedFirst = { by: 'created_at', order: 'desc' } as const;
    for await (const entry of entries(source, { ...threadCriteria(source, target), sort: newestCreatedFirst })) ids.add(entry.id);
  }
  return { ids, update };
}

export async function write(
  source: Writer, { ids, update }: Awaited<ReturnType<typeof prepare>>, preview: () => void,
) {
  const failures: { id: string; error: unknown }[] = [];
  const queue = ids.values();
  async function worker() {
    for (const id of queue) {
      try {
        if (update) await source.update(id, update);
        else await source.remove(id);
      } catch (error) {
        failures.push({ id, error });
        ids.delete(id);
        preview();
      }
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  return { failures, succeeded: [...ids] };
}

function changed<T extends Mail>(mail: T, change: Change): T {
  switch (change.kind) {
    case 'read':
    case 'starred':
      return { ...mail, email: { ...mail.email, [change.kind]: change.value } };
    case 'archived':
      return { ...mail, archived: change.value };
    case 'tag': {
      const tags = new Set(mail.tags);
      if (change.value) tags.add(change.tagId);
      else tags.delete(change.tagId);
      return { ...mail, tags: [...tags] };
    }
    case 'delete':
      return mail;
  }
}

export function editThread(items: (Mail | Problem)[], { ids, change }: Edit) {
  return items.filter(item => change.kind !== 'delete' || !ids.has(item.id))
    .map(item => ids.has(item.id) && 'email' in item ? changed(item, change) : item);
}

function visible(mail: Mail, query: Query) {
  const { email, archived } = mail;
  if (query.folder === 'archive' ? !archived : (!query.folder || query.folder === 'inbox') && archived) return false;
  if (query.folder === 'sent' && email.direction !== 'Outbound') return false;
  if (query.unread && email.read) return false;
  if ((query.folder === 'starred' || query.starred) && !email.starred) return false;
  if (query.attachments && !email.attachments?.length) return false;
  if (query.since && email.receivedAt < query.since) return false;
  if (query.before && email.receivedAt >= query.before) return false;
  return true;
}

function matchesText({ email }: Mail, query: Query) {
  if (!query.text?.trim()) return true;
  const fold = (value: string) => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const needle = fold(query.text.trim());
  const fields = {
    subject: [email.subject], sender: [email.fromName, email.fromAddress], snippet: [email.snippet],
    recipient: [...email.to ?? [], ...email.cc ?? []],
  };
  return [...query.in ?? defaults].some(key => fields[key].some(value => value && fold(value).includes(needle)));
}

function editRow(row: Row, { ids, change }: Edit): Row {
  const members = row.members.filter(member => change.kind !== 'delete' || !ids.has(member.id))
    .map(member => ids.has(member.id) ? changed(member, change) : member);
  const latest = ids.has(row.latest.id) ? changed(row.latest, change) : row.latest;
  return { ...row, latest, members };
}

function visibleRow(row: Row, query: Query): Row[] {
  const { latest, members } = row;
  if (!visible(latest, query) || !members.some(member => member.id === latest.id)) {
    const remaining = members.filter(member => visible(member, query) && matchesText(member, query));
    const next = remaining.sort((a, b) => b.email.receivedAt.localeCompare(a.email.receivedAt))[0];
    if (!next) return [];
    return [{ ...row, latest: next }];
  }
  return [row];
}

export function visibleList(list: List, query: Query): List {
  return {
    ...list,
    batches: list.batches.map(batch => ({ ...batch, rows: batch.rows.flatMap(row => visibleRow(row, query)) })),
  };
}

export function editList(list: List, edit: Edit): List {
  return {
    ...list,
    batches: list.batches.map(batch => ({
      rows: batch.rows.map(row => editRow(row, edit)),
      problems: batch.problems.filter(item => edit.change.kind !== 'delete' || !edit.ids.has(item.id)),
    })),
  };
}
