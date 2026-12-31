import type { CountEntries, Entry, FieldValue, FilterNode, SearchEntries, Tag, UpdateEntry } from '@comnipl/miloa-plugin-contract';
import { completeEmailFields, encodeEmail, resolveEmailTag, type Email } from '@inbox/schema';
import { ulid } from 'ulid';

const newId = () => ulid().toLowerCase();
const timestamp = (index: number) => new Date(index * 1000).toISOString();

export const tag: Tag = {
  id: newId(), name: 'Email', kind: 'tag', fields: completeEmailFields([], newId),
  color: 'gray', parent_id: null, description: null, order: 0, derives: {},
  created_by: newId(), updated_by: null, created_at: timestamp(0), updated_at: timestamp(0), revision: '1',
};
export const ids = resolveEmailTag(tag);

export function message(index: number, email: Partial<Email> = {}, entry: Partial<Entry> = {}): Entry {
  return {
    id: String(index), title: `Subject ${index}`, body: 'unsearchable',
    tag_ids: [tag.id], field_values: encodeEmail({
      subject: `Subject ${index}`, receivedAt: timestamp(index), account: 'home', read: false, starred: false, ...email,
    }, ids),
    file_ids: [], created_by: tag.created_by, updated_by: null, created_at: timestamp(index),
    updated_at: timestamp(index), deleted_at: null, revision: '1', ...entry,
  };
}

function compare(a: unknown, b: unknown, op: string) {
  if (op === 'gte') return String(a) >= String(b);
  if (op === 'lt') return String(a) < String(b);
  if (op === 'not_eq') return a !== b;
  if (op === 'eq') return a === b;
  if (op === 'contains') return typeof a === 'string' && a.toLowerCase().includes(String(b).toLowerCase());
  throw new Error(op);
}

function matches(entry: Entry, node: FilterNode, item?: FieldValue): boolean {
  switch (node.kind) {
    case 'and': return node.conditions.every(n => matches(entry, n));
    case 'or': return node.conditions.some(n => matches(entry, n));
    case 'has_tag': return entry.tag_ids.includes(node.tag_id);
    case 'is_not_null': return entry.field_values[node.field_id] !== undefined;
    case 'is_null': return entry.field_values[node.field_id] === undefined;
    case 'title': return compare(entry.title, node.value, node.operator);
    case 'field': {
      const field = entry.field_values[node.field_id];
      if (field?.type === 'enum' && node.value.type === 'enum') {
        return compare(field.value.variant_id, node.value.value.variant_id, node.operator);
      }
      return field?.type === node.value.type && compare(field.value, node.value.value, node.operator);
    }
    case 'items': {
      const field = entry.field_values[node.field_id!];
      if (node.quantifier !== 'any') throw new Error(node.quantifier);
      return field?.type === 'array' && field.value.some(value => matches(entry, node.condition, value));
    }
    case 'item': return item?.type === node.value.type && compare(item.value, node.value.value, node.operator);
    default: throw new Error(node.kind);
  }
}

export class TestHost {
  ids = ids;
  baseFilter: FilterNode | null = null;
  pages: SearchEntries[] = [];
  counts: CountEntries[] = [];
  writes: string[] = [];
  fail = new Set<string>();
  empty = new Set<number>();
  peak = 0;
  active = 0;
  beforeWrite?: (id: string) => Promise<void>;

  constructor(public data: Entry[], public size = 50) {}

  private filter({ filter, archived = 'exclude' }: CountEntries) {
    return this.data.filter(e => (archived === 'include' || (archived === 'only') === (e.archived_at != null))
      && (!filter || matches(e, filter)));
  }

  async get(id: string) {
    const entry = this.data.find(item => item.id === id);
    if (!entry) throw new Error('entry not found');
    return entry;
  }

  async count(params: CountEntries) {
    this.counts.push(params);
    return this.filter(params).length;
  }

  async search(params: SearchEntries) {
    this.pages.push(params);
    const { by, order } = params.sort ?? { by: 'created_at', order: 'desc' };
    const value = (e: Entry) => String(typeof by === 'object' ? e.field_values[by.field_id]?.value : e[by]);
    const sorted = this.filter(params).sort((a, b) =>
      (value(a).localeCompare(value(b)) || a.id.localeCompare(b.id)) * (order === 'desc' ? -1 : 1));
    const cursor = params.cursor?.split('/')[0];
    if (this.empty.has(this.pages.length)) {
      return { entries: [], next_cursor: `${cursor ?? ''}/skip${this.pages.length}` };
    }
    const start = cursor ? sorted.findIndex(e => e.id === cursor) + 1 : 0;
    const entries = sorted.slice(start, start + Math.min(params.limit ?? 50, this.size));
    return { entries, next_cursor: start + entries.length < sorted.length ? entries.at(-1)!.id : null };
  }

  async update(id: string, patch: UpdateEntry) {
    this.writes.push(id);
    this.peak = Math.max(this.peak, ++this.active);
    await this.beforeWrite?.(id);
    this.active--;
    if (this.fail.has(id)) throw new Error('update failed');
    const i = this.data.findIndex(e => e.id === id);
    const entry = this.data[i]!;
    const tags = new Set([...entry.tag_ids, ...patch.add_tag_ids ?? []]);
    for (const tag of patch.remove_tag_ids ?? []) tags.delete(tag);
    const field_values = { ...entry.field_values };
    for (const [field, value] of Object.entries(patch.field_values ?? {})) {
      if (value) field_values[field] = value;
    }
    this.data[i] = {
      ...entry, tag_ids: [...tags], field_values,
      archived_at: patch.archived === undefined ? entry.archived_at : patch.archived ? timestamp(1) : null,
    };
  }

  async remove(id: string) {
    this.writes.push(id);
    this.data = this.data.filter(e => e.id !== id);
  }
}
