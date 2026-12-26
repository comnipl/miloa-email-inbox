import type { CountEntries } from '@comnipl/miloa-plugin-contract';
import { editList, editThread, targets, write, type Change, type Edit, type Target, type Writer } from './changes';
import { loadList, reloadList, type List } from './list';
import { criteria, readThread, type Query, type Source, type Thread } from './search';

interface Host extends Source, Writer {
  count: (params: CountEntries) => Promise<number>;
}

interface Snapshot<T> {
  data: T | null;
  loading: boolean;
  error: unknown;
  writing: boolean;
}

class Live<T> {
  private state: Snapshot<T> = { data: null, loading: true, error: null, writing: false };
  private listeners = new Set<() => void>();
  private reading?: AbortController;
  private queued?: 'first' | 'refresh';
  private timer?: ReturnType<typeof setTimeout>;
  private base: T | null = null;

  constructor(
    private mailbox: Mailbox,
    private load: (signal: AbortSignal, current: T | null, more: boolean) => Promise<T>,
    private project: (data: T, edit: Edit) => T = data => data,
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

  preview(edit?: Edit) {
    const data = edit && this.base !== null ? this.project(this.base, edit) : this.base;
    this.publish({ data, writing: true });
  }

  commit() {
    this.base = this.state.data;
    this.reading?.abort();
    this.publish({ writing: this.mailbox.writing });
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

  private async read(mode: 'refresh' | 'first' | 'more' = 'refresh'): Promise<void> {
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
      const data = await this.load(signal, mode === 'first' ? null : this.base, mode === 'more');
      if (!signal.aborted) {
        this.base = data;
        if (this.mailbox.writing) this.preview(this.mailbox.edit);
        else this.publish({ data });
      }
    } catch (error) {
      if (!signal.aborted) this.publish({ error });
    }
    this.reading = undefined;
    if (this.queued && this.listeners.size && signal.aborted) return this.read(this.queued);
    this.publish({ loading: false });
    if (this.queued && this.listeners.size) this.notify();
  }
}

export class Mailbox {
  readonly observers = new Set<Pick<Live<unknown>, 'preview' | 'commit' | 'notify'>>();
  private queue = Promise.resolve();
  private pending = 0;

  get writing() {
    return this.pending > 0;
  }

  edit?: Edit;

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

  list(query: Query) {
    return new Live<List>(this, (signal, current, more) => {
      const source = this.source(signal);
      return more && current ? loadList(source, query, current) : reloadList(source, query, current?.loads ?? 1);
    }, (list, edit) => editList(list, query, edit));
  }

  thread(thread: Thread) {
    return new Live(this, signal => readThread(this.source(signal), thread), editThread);
  }

  unread(account?: string) {
    return new Live(this, () => this.host.count(criteria(this.host, { folder: 'unread', account })));
  }

  refresh = () => {
    if (!this.writing) for (const view of this.observers) view.notify();
  };

  change = (target: Target, change: Change) => {
    const selection = targets(this.host, target).then(ids => ({ ids }), error => ({ error }));
    this.pending++;
    if (this.pending === 1) for (const view of this.observers) view.preview();
    const task = this.queue.then(async () => {
      try {
        const result = await selection;
        if ('error' in result) throw result.error;
        return await write(this.host, result.ids, change, edit => {
          this.edit = edit;
          for (const view of this.observers) view.preview(edit);
        });
      } finally {
        this.pending--;
        this.edit = undefined;
        for (const view of this.observers) view.commit();
      }
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  };
}
