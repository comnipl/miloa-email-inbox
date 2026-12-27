import { decodeEmail, completeEmailFields, resolveEmailTag, type FieldValues, type Tag } from '@inbox/schema';

export const id = (n: number) => String(n).padStart(26, '0');
let sequence = 0;
const emailTag = { id: id(0), kind: 'tag', fields: completeEmailFields([], () => id(++sequence)) } as const;
export const ids = resolveEmailTag(emailTag);

type Entry = {
  revision: string;
  id: string; field_values: FieldValues; tag_ids: string[]; title: string; body: string;
  archived?: boolean; deleted?: boolean;
};
type Search = {
  archived: string; include_deleted: boolean; cursor?: string;
  filter: { kind: string; conditions: { kind: string; field_id: string; tag_id: string; operator: string; value: unknown }[] };
};

export type Call = 'get' | 'schema' | 'link' | 'put' | 'create' | 'search' | 'archive' | 'read' | 'warn' | 'body' | 'fields';

export class Fake {
  tag: Pick<Tag, 'id' | 'kind' | 'fields'> | undefined = emailTag;
  entries: Entry[] = [];
  private nextFile = 100;
  files = new Map<string, { filename: string; content_type: string; data?: string; bytes?: Uint8Array }>();
  calls: Call[] = [];
  searches: Search[] = [];
  emptyPage = false;
  loseResponse = false;
  maxSize = 1_000_000;
  intercept?: (call: Call) => Response | undefined;
  boundary?: (when: 'before' | 'after', call: Call) => Promise<void>;

  async external<T>(call: Call, run: () => Promise<T>) {
    this.calls.push(call);
    await this.boundary?.('before', call);
    const result = await run();
    await this.boundary?.('after', call);
    return result;
  }

  private missing(values: FieldValues) {
    const mail = decodeEmail(values, ids);
    const files = [mail.textBody, mail.htmlBody, mail.rawEml, ...mail.attachments ?? [], ...mail.inlineAssets?.map(a => a.file) ?? []];
    const file_id = files.find(file => file && this.files.get(file)?.data === undefined);
    if (file_id) return Response.json({ error: 'entry_rejected', problem: { code: 'file_missing', file_id } }, { status: 400 });
  }

  fetch = async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    const path = new URL(url).pathname;
    const call = path.endsWith('/body') ? 'body' : init.method === 'PUT' ? 'put' : path.endsWith('/upload-links') ? 'link' :
      path.includes('/tags/') ? 'schema' :
      path.endsWith('/search') ? 'search' : path.endsWith('/entries') ? 'create' :
      request.method === 'GET' ? 'read' : String(init.body).includes('archived') ? 'archive' :
      String(init.body).includes(ids.fields.snippet) ? 'fields' : 'warn';
    const response = await this.external(call, async () => {
      const override = this.intercept?.(call);
      if (override) return override;
      if (call === 'put') {
        const file = this.files.get(path.slice(1));
        if (!file || request.headers.get('x-miloa-transfer-token') !== 'transfer' || request.headers.has('authorization')) {
          return new Response(null, { status: 403 });
        }
        file.bytes = new Uint8Array(await request.arrayBuffer());
        file.data = new TextDecoder().decode(file.bytes);
        return Response.json({ status: 'ready' });
      }
      if (request.headers.get('authorization') !== 'Bearer private-token' ||
          request.headers.get('Miloa-Version') !== '2026-11-18' || !url.startsWith('https://api.test/workspaces/00000000000000000000000001/')) {
        return new Response(null, { status: 401 });
      }
      if (call === 'schema') return this.tag ? Response.json(this.tag) : new Response(null, { status: 404 });
      if (call === 'link') {
        const file_id = id(this.nextFile++);
        this.files.set(file_id, await request.json());
        return Response.json({ file_id, url: 'https://files.test/' + file_id, token: 'transfer', max_size: this.maxSize });
      }
      if (call === 'create') {
        const entry = { ...await request.json<Entry>(), id: id(1000 + this.entries.length), revision: 'r1' };
        const error = this.missing(entry.field_values);
        if (error) return error;
        this.entries.push(entry);
        return Response.json(entry);
      }
      if (call === 'search') {
        const search = await request.json<Search>();
        this.searches.push(search);
        if (this.emptyPage && !search.cursor) return Response.json({ entries: [], next_cursor: 'second' });
        const entries = !this.tag ? [] : this.entries.filter(entry =>
          (!entry.deleted || search.include_deleted) && (!entry.archived || search.archived === 'include') &&
          search.filter.kind === 'and' && search.filter.conditions.every(condition => {
            if (condition.kind === 'has_tag') return entry.tag_ids.includes(condition.tag_id);
            const field = entry.field_values[condition.field_id];
            if (condition.kind === 'is_null') return field === undefined;
            return condition.kind === 'field' && condition.operator === 'eq' &&
              JSON.stringify(field) === JSON.stringify(condition.value);
          }));
        return Response.json({ entries, next_cursor: null });
      }
      const entry = this.entries.find(entry => path.endsWith('/' + entry.id + (call === 'body' ? '/body' : '')));
      if (!entry || entry.deleted) return new Response(null, { status: 404 });
      if (call === 'body') {
        const update = await request.json<{ expected_revision: string; body: string }>();
        if (update.expected_revision !== entry.revision) return new Response(null, { status: 409 });
        entry.body = update.body;
        entry.revision += 'b';
      }
      if (call === 'fields') {
        const update = await request.json<Entry>();
        const field_values = { ...entry.field_values, ...update.field_values };
        const error = this.missing(field_values);
        if (error) return error;
        Object.assign(entry, update, { field_values, revision: entry.revision + 'f' });
      }
      if (call === 'archive') entry.archived = (await request.json<{ archived: boolean }>()).archived;
      if (call === 'warn') entry.field_values = { ...entry.field_values, ...(await request.json<Entry>()).field_values };
      return Response.json(entry);
    });
    if (call === 'create' && this.loseResponse) {
      this.loseResponse = false;
      throw new Error('response lost');
    }
    return response;
  };
}
