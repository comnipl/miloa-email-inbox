import type { CountEntries } from '@comnipl/miloa-plugin-contract';
import { editList, editThread, write, type Change, type Edit, type Target, type Writer } from './changes';
import { loadList, type List } from './list';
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
  private dirty = false;
  private base: T | null = null;

  constructor(
    private mailbox: Mailbox,
    private load: (signal: AbortSignal, previous?: T) => Promise<T>,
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
        this.reading?.abort();
      }
    };
  };

  private publish(state: Partial<Snapshot<T>>) {
    this.state = { ...this.state, ...state };
    for (const listener of this.listeners) listener();
  }

  preview(edit?: Edit) {
    this.reading?.abort();
    const data = edit && this.base !== null ? this.project(this.base, edit) : this.base;
    this.publish({ data, writing: true });
  }

  commit() {
    this.base = this.state.data;
    this.publish({ writing: false });
    this.refresh();
  }

  refresh = () => this.read();
  more = () => {
    if (this.base && !this.reading && !this.mailbox.writing) return this.read(this.base);
  };

  private async read(previous?: T) {
    if (this.mailbox.writing) {
      this.dirty = true;
      this.preview(this.mailbox.edit);
      return;
    }
    if (this.reading) {
      this.dirty = true;
      return;
    }
    this.reading = new AbortController();
    const { signal } = this.reading;
    this.dirty = false;
    this.publish({ loading: true, error: null, writing: false });
    try {
      const data = await this.load(signal, previous);
      if (!this.dirty && !signal.aborted) {
        this.base = data;
        this.publish({ data });
      }
    } catch (error) {
      if (!this.dirty && !signal.aborted) this.publish({ error });
    } finally {
      this.reading = undefined;
      if (this.dirty && this.listeners.size && !this.mailbox.writing) await this.read();
      else this.publish({ loading: false });
    }
  }
}

export class Mailbox {
  readonly observers = new Set<Pick<Live<unknown>, 'preview' | 'commit' | 'refresh'>>();
  writing = false;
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
    return new Live<List>(this, (signal, previous) => loadList(this.source(signal), query, previous),
      (list, edit) => editList(list, query, edit));
  }

  thread(thread: Thread) {
    return new Live(this, signal => readThread(this.source(signal), thread), editThread);
  }

  unread(account?: string) {
    return new Live(this, () => this.host.count(criteria(this.host, { folder: 'unread', account })));
  }

  refresh = () => {
    if (!this.writing) for (const view of this.observers) void view.refresh();
  };

  change = async (target: Target, change: Change) => {
    if (this.writing) throw new Error('A mail update is already in progress');
    this.writing = true;
    for (const view of this.observers) view.preview();
    try {
      return await write(this.host, target, change, edit => {
        this.edit = edit;
        for (const view of this.observers) view.preview(edit);
      });
    } finally {
      this.writing = false;
      this.edit = undefined;
      for (const view of this.observers) view.commit();
    }
  };
}
