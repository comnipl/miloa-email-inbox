import type { UpdateEntry } from '@comnipl/miloa-plugin-contract';
import type { EmailIds } from '@inbox/schema';
import type { Header, List, Row } from './list';
import { entries, threadCriteria, type Mail, type Problem, type Query, type Source, type Thread } from './search';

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

export async function targets(source: Source, target: Target) {
  const ids = new Set<string>();
  if ('id' in target) ids.add(target.id);
  else {
    const newestCreatedFirst = { by: 'created_at', order: 'desc' } as const;
    for await (const entry of entries(source, { ...threadCriteria(source, target), sort: newestCreatedFirst })) ids.add(entry.id);
  }
  return ids;
}

export async function write(
  source: Source & Writer, ids: Set<string>, change: Change, preview: (edit: Edit) => void,
) {
  const update = patch(source.ids, change);
  const failures: { id: string; error: unknown }[] = [];
  const queue = ids.values();
  preview({ ids, change });
  async function worker() {
    for (const id of queue) {
      try {
        if (update) await source.update(id, update);
        else await source.remove(id);
      } catch (error) {
        failures.push({ id, error });
        ids.delete(id);
        preview({ ids, change });
      }
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  return { failures, succeeded: [...ids] };
}

function changed<T extends Header>(mail: T, change: Change): T {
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

function visible(mail: Header, query: Query) {
  switch (query.folder) {
    case 'all': return true;
    case 'archive': return mail.archived;
    case 'unread': return !mail.archived && !mail.email.read;
    case 'starred': return mail.email.starred;
    default: return !mail.archived;
  }
}

function editRow(row: Row, query: Query, { ids, change }: Edit): Row[] {
  const members = row.members.filter(member => change.kind !== 'delete' || !ids.has(member.id))
    .map(member => ids.has(member.id) ? changed(member, change) : member);
  let latest = ids.has(row.latest.id) ? changed(row.latest, change) : row.latest;
  if (ids.has(latest.id) && (change.kind === 'delete' || !visible(latest, query))) {
    if (query.text?.trim()) return [];
    const remaining = members.filter(member => visible(member, query));
    const next = remaining.sort((a, b) => b.email.receivedAt.localeCompare(a.email.receivedAt))[0];
    if (!next) return [];
    latest = next;
  }
  return [{ ...row, latest, members }];
}

export function editList(list: List, query: Query, edit: Edit): List {
  return {
    ...list,
    batches: list.batches.map(batch => ({
      rows: batch.rows.flatMap(row => editRow(row, query, edit)),
      problems: batch.problems.filter(item => edit.change.kind !== 'delete' || !edit.ids.has(item.id)),
    })),
  };
}
