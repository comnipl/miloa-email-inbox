import type { CountEntries, Entry, EntryPage } from '@comnipl/miloa-plugin-contract';
import { editList, editThread, prepare, visibleList, write, type Change, type Edit, type Target, type Writer } from './changes';
import { loadList, reloadList, type List } from './list';
import { criteria, decode, readThread, type Query, type Source, type Thread } from './search';

interface Host extends Source, Writer {
  get: (id: string) => Promise<Entry | null>;
  count: (params: CountEntries) => Promise<number>;
}

interface Snapshot<T> {
  data: T | null;
  loading: boolean;
  error: unknown;
  writing: boolean;
}

type ReadMode = 'refresh' | 'first' | 'more' | 'extend';

class Live<T> {
  private state: Snapshot<T> = { data: null, loading: true, error: null, writing: false };
  private listeners = new Set<() => void>();
  private reading?: AbortController;
  private queued?: 'first' | 'refresh';
  private timer?: ReturnType<typeof setTimeout>;
  private base: T | null = null;

  constructor(
    private mailbox: Mailbox,
    private load: (signal: AbortSignal, current: T | null, mode: ReadMode) => Promise<T>,
    private project: (data: T, edit: Edit) => T = data => data,
    private visible: (data: T) => T = data => data,
  ) {}

  snapshot = () => this.state;

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    if (this.listeners.size === 1) {
      this.mailbox.observers.add(this);
      this.refresh();
    }
    return () => {
      this.listeners.delete(notify);
      if (!this.listeners.size) {
        this.mailbox.observers.delete(this);
        clearTimeout(this.timer);
        this.timer = undefined;
        this.reading?.abort();
      }
    };
  };

  private publish(state: Partial<Snapshot<T>>) {
    this.state = { ...this.state, ...state };
    for (const listener of this.listeners) listener();
  }

  preview() {
    let data = this.base;
    if (data !== null) {
      for (const edit of this.mailbox.pending) {
        if (edit.ids.size) data = this.project(data, edit);
      }
      data = this.visible(data);
    }
    this.publish({ data, writing: this.mailbox.writing });
  }

  commit(edit: Edit) {
    if (this.base !== null && edit.ids.size) this.base = this.project(this.base, edit);
    this.reading?.abort();
    this.preview();
    if (!this.mailbox.writing || this.reading) void this.refresh();
  }

  notify() {
    if (this.reading) {
      this.queued ??= 'refresh';
      return;
    }
    this.timer ??= setTimeout(this.refresh, 300);
  }

  refresh = () => this.read();
  first = () => this.read('first');
  more = () => {
    if (this.base && !this.reading) return this.read('more');
  };

  private async read(mode: ReadMode = 'refresh'): Promise<void> {
    if (this.reading) {
      if (mode === 'first') {
        this.queued = 'first';
        this.reading.abort();
      } else this.queued ??= 'refresh';
      return;
    }
    this.queued = mode === 'more' && this.timer ? 'refresh' : undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reading = new AbortController();
    const { signal } = this.reading;
    this.publish({ loading: true, error: null, writing: this.mailbox.writing });
    try {
      const data = await this.load(signal, this.base, mode);
      if (!signal.aborted) {
        this.base = data;
        this.preview();
      }
    } catch (error) {
      if (!signal.aborted) this.publish({ error });
    }
    this.reading = undefined;
    return this.finishRead(mode, signal);
  }

  private finishRead(mode: ReadMode, signal: AbortSignal) {
    if (this.queued && this.listeners.size && signal.aborted) {
      if (this.queued === 'first') return this.read('first');
      return this.read(mode === 'more' ? 'extend' : mode);
    }
    this.publish({ loading: false });
    if (this.queued && this.listeners.size) this.notify();
  }
}

export class Mailbox {
  readonly observers = new Set<Pick<Live<unknown>, 'preview' | 'commit' | 'notify'>>();
  private queue = Promise.resolve();
  readonly pending = new Set<Edit>();

  get writing() {
    return this.pending.size > 0;
  }

  constructor(private host: Host) {}

  private source(signal: AbortSignal): Source {
    return {
      ids: this.host.ids, baseFilter: this.host.baseFilter,
      search: params => {
        signal.throwIfAborted();
        return this.host.search(params);
      },
    };
  }

  list(query: Query, holdArrivals = false) {
    let holdAfter: string | undefined;
    return new Live<List>(this, (signal, current, mode) => {
      const source = this.source(signal);
      if (holdArrivals && (!current || mode === 'first')) holdAfter = new Date().toISOString();
      if (mode === 'more' && current) return loadList(source, query, current, holdAfter);
      const depth = mode === 'first' ? 1 : current?.loads ?? 1;
      return reloadList(source, query, mode === 'extend' ? depth + 1 : depth, holdAfter);
    }, editList, list => visibleList(list, query));
  }

  message(id: string) {
    return new Live(this, async () => {
      const entry = await this.host.get(id);
      return !entry || entry.deleted_at || !entry.tag_ids.includes(this.host.ids.tagId) ? [] : [decode(entry, this.host.ids)];
    }, editThread);
  }

  thread(thread: Thread) {
    return new Live(this, signal => readThread(this.source(signal), thread), editThread);
  }

  async accounts(signal: AbortSignal) {
    const source = this.source(signal);
    const field_id = source.ids.fields.account;
    const names = new Set<string>();
    const base = criteria(source, { folder: 'all' });
    let cursor: string | null = null;
    do {
      const page: EntryPage = await source.search({
        archived: 'include', limit: 20, ...(cursor ? { cursor } : {}),
        filter: { kind: 'and', conditions: [
          base.filter!, { kind: 'is_not_null', field_id },
          ...Array.from(names, value => ({ kind: 'field', field_id, operator: 'not_eq', value: { type: 'text', value } } as const)),
        ] },
      });
      const size = names.size;
      for (const entry of page.entries) {
        const account = entry.field_values[field_id];
        if (account?.type === 'text') names.add(account.value);
      }
      cursor = page.next_cursor;
      if (!cursor) break;
      if (names.size !== size) cursor = null;
    } while (!signal.aborted);
    return [...names].filter(Boolean);
  }

  unread(account?: string) {
    return new Live(this, () => this.host.count(criteria(this.host, { unread: true, account })));
  }

  refresh = () => {
    if (!this.writing) for (const view of this.observers) view.notify();
  };

  private preview = () => {
    for (const view of this.observers) view.preview();
  };

  async resolve(targets: Target[]) {
    return (await prepare(this.host, targets, { kind: 'delete' })).ids;
  }

  change = (target: Target | readonly Target[], change: Change) => {
    const edit: Edit = { ids: new Set(), change };
    this.pending.add(edit);
    this.preview();
    const selection = prepare(this.host, target, change).then(result => {
      edit.ids = result.ids;
      this.preview();
      return result;
    }, error => ({ error }));
    const task = this.queue.then(async () => {
      try {
        const result = await selection;
        if ('error' in result) throw result.error;
        return await write(this.host, result, this.preview);
      } finally {
        this.pending.delete(edit);
        for (const view of this.observers) view.commit(edit);
      }
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  };
}
