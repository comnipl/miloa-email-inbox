import type { ImportMetadata, ImportProgress, WorkerConfig } from '@inbox/schema';
import { deliveryAccount } from './forwarding';
import type { ParsedMail } from './parseMail';

export type Receipt = { rawKey: string; rcptTo: string; mailFrom: string; receivedAt: number } & (
  | Pick<ImportMetadata, 'direction' | 'state'>
  | { direction?: never; state?: never }
);
export type Identity = { account: string; thread_id: string; message_id: string };
export type Mail = {
  id: number;
  raw_key: string;
  rcpt_to: string;
  mail_from: string;
  received_at: number;
  import_direction: ImportMetadata['direction'] | null;
  import_state: string | null;
  import_only: number;
  starts: number;
  attempts: number;
  archive: number;
  finished_at: number | null;
} & (
  | (Identity & { create_at: number | null; entry_id: string | null })
  | { account: null; thread_id: null; message_id: null; create_at: null; entry_id: null }
);

type State = 'queued' | 'failed' | 'done' | 'duplicate';
type Gate = { until: number; error: string } & ({ kind: 'pause' } | { kind: 'wait'; count: number });

export class Ledger {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS mail (
        id INTEGER PRIMARY KEY AUTOINCREMENT, raw_key TEXT NOT NULL UNIQUE,
        rcpt_to TEXT NOT NULL, mail_from TEXT NOT NULL, received_at INTEGER NOT NULL UNIQUE,
        state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, starts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL, error TEXT, account TEXT, message_id TEXT, thread_id TEXT,
        dedup_key TEXT UNIQUE, duplicate_of INTEGER, create_at INTEGER, archive INTEGER NOT NULL DEFAULT 0,
        entry_id TEXT, finished_at INTEGER, raw_deleted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS by_entry ON mail(entry_id);
      CREATE INDEX IF NOT EXISTS due ON mail(state, next_at);
      CREATE INDEX IF NOT EXISTS expiry ON mail(finished_at)
        WHERE state IN ('done', 'duplicate') AND raw_deleted_at IS NULL;
      CREATE TABLE IF NOT EXISTS file (
        mail_id INTEGER NOT NULL, hash TEXT NOT NULL, file_id TEXT NOT NULL,
        PRIMARY KEY (mail_id, hash)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS message_ref (
        account TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT NOT NULL, arrived INTEGER NOT NULL,
        PRIMARY KEY (account, message_id)
      ) WITHOUT ROWID
    `);
    const columns = this.sql.exec('PRAGMA table_info(mail)').toArray();
    const additions = { import_direction: 'TEXT', import_state: 'TEXT', import_only: 'INTEGER NOT NULL DEFAULT 0' };
    for (const [name, type] of Object.entries(additions)) {
      if (!columns.some(column => column.name === name)) this.sql.exec(`ALTER TABLE mail ADD COLUMN ${name} ${type}`);
    }
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS queue ON mail(state, import_only, next_at);
      CREATE INDEX IF NOT EXISTS import_progress ON mail(rcpt_to, state, import_direction) WHERE import_direction IS NOT NULL
    `);
  }

  get importUntil() {
    return this.storage.kv.get<number>('importUntil') ?? 0;
  }

  set importUntil(until: number) {
    this.storage.kv.put('importUntil', until);
  }

  get gate() {
    return this.storage.kv.get<Gate>('gate');
  }

  set gate(value: Gate | undefined) {
    if (value) this.storage.kv.put('gate', value);
    else this.storage.kv.delete('gate');
  }

  existing(keys: string[]) {
    return this.sql.exec<{ raw_key: string }>(
      `SELECT raw_key FROM mail WHERE raw_key IN (${keys.map(() => '?').join(',')})`, ...keys,
    ).toArray().map(row => row.raw_key);
  }

  register({ rawKey, rcptTo, mailFrom, receivedAt, direction, state }: Receipt) {
    if (this.existing([rawKey]).length) return;
    while (this.sql.exec('SELECT id FROM mail WHERE received_at = ?', receivedAt).next().value) receivedAt++;
    this.sql.exec(`INSERT INTO mail(raw_key, rcpt_to, mail_from, received_at, state, next_at,
      import_direction, import_state, import_only) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      rawKey, rcptTo, mailFrom, receivedAt, Date.now(), direction ?? null,
      state && state !== 'rules' ? JSON.stringify(state) : null, Number(!!direction));
  }

  private first(importOnly: boolean) {
    return this.sql.exec<{ id: number; next_at: number }>(`SELECT id, next_at FROM mail
      WHERE state = 'queued' AND import_only = ?
      ORDER BY next_at, id LIMIT 1`, Number(importOnly)).next().value;
  }

  start() {
    const now = Date.now();
    let row = this.first(false);
    if (!row || row.next_at > now) {
      if (this.importUntil > now) return;
      row = this.first(true);
      if (!row || row.next_at > now) return;
    }
    return this.sql.exec<Mail>('UPDATE mail SET starts = starts + 1 WHERE id = ? RETURNING *', row.id).one();
  }

  resetStarts(id: number) {
    this.sql.exec('UPDATE mail SET starts = 0 WHERE id = ?', id);
  }

  identify(row: Mail, config: WorkerConfig, parsed: ParsedMail): Identity | { failedId: number; error: string } | undefined {
    if (row.thread_id !== null) return row;
    const account = deliveryAccount(config, row.rcpt_to, parsed.headers, row.import_direction)?.name ?? row.rcpt_to.toLowerCase();
    const { messageId } = parsed;
    const key = JSON.stringify([account, messageId, parsed.fromAddress?.toLowerCase(), parsed.sentAt]);
    return this.storage.transactionSync(() => {
      const duplicate = this.sql.exec<{ id: number }>('SELECT id FROM mail WHERE dedup_key = ?', key).next().value;
      if (duplicate) {
        this.sql.exec("UPDATE mail SET state = 'duplicate', duplicate_of = ?, finished_at = ? WHERE id = ?",
          duplicate.id, Date.now(), row.id);
        this.gate = undefined;
        if (!row.import_only) {
          const first = this.sql.exec<{ error: string | null }>(`UPDATE mail SET import_only = 0,
            attempts = CASE WHEN state = 'queued' THEN 0 ELSE attempts END,
            next_at = CASE WHEN state = 'queued' THEN MIN(next_at, ?) ELSE next_at END,
            error = CASE WHEN state = 'failed' THEN error END
            WHERE id = ? AND import_only = 1 AND entry_id IS NULL AND state IN ('queued', 'failed')
            RETURNING error`, Date.now(), duplicate.id).next().value;
          if (first?.error) return { failedId: duplicate.id, error: first.error };
        }
        return;
      }
      const lookup = (id: string) => this.sql.exec<{ thread_id: string; arrived: number }>(
        'SELECT thread_id, arrived FROM message_ref WHERE account = ? AND message_id = ?', account, id,
      ).next().value;
      const own = lookup(messageId);
      let thread = own?.arrived === 0 ? own.thread_id : undefined;
      const refs = parsed.references ?? [];
      const parents = (refs.length > 100 ? [refs[0]!, ...refs.slice(-99)] : refs.slice()).reverse();
      if (parsed.inReplyTo) parents.unshift(parsed.inReplyTo);
      for (const parent of parents) {
        if (thread) break;
        thread = lookup(parent)?.thread_id;
      }
      thread ??= crypto.randomUUID();
      this.sql.exec(`INSERT INTO message_ref VALUES (?, ?, ?, 1)
        ON CONFLICT(account, message_id) DO UPDATE SET arrived = 1`, account, messageId, thread);
      for (const parent of parents) {
        this.sql.exec('INSERT OR IGNORE INTO message_ref VALUES (?, ?, ?, 0)', account, parent, thread);
      }
      this.sql.exec('UPDATE mail SET account = ?, message_id = ?, thread_id = ?, dedup_key = ? WHERE id = ?',
        account, messageId, thread, key, row.id);
      return { account, thread_id: thread, message_id: messageId };
    });
  }

  file(id: number, hash: string) {
    return this.sql.exec<{ file_id: string }>('SELECT file_id FROM file WHERE mail_id = ? AND hash = ?', id, hash)
      .next().value?.file_id;
  }

  saveFile(id: number, hash: string, file: string) {
    this.sql.exec('INSERT INTO file VALUES (?, ?, ?)', id, hash, file);
  }

  forgetFile(id: number, file: string) {
    this.sql.exec('DELETE FROM file WHERE mail_id = ? AND file_id = ?', id, file);
  }

  creating(id: number, archive: boolean) {
    this.sql.exec('UPDATE mail SET create_at = ?, archive = ? WHERE id = ?', Date.now(), Number(archive), id);
  }

  clearCreate(id: number) {
    this.sql.exec('UPDATE mail SET create_at = NULL WHERE id = ?', id);
  }

  created(id: number, entryId: string) {
    this.sql.exec('UPDATE mail SET entry_id = ? WHERE id = ?', entryId, id);
  }

  done(id: number, error: string | null = null) {
    this.sql.exec("UPDATE mail SET state = 'done', error = ?, finished_at = COALESCE(finished_at, ?) WHERE id = ?",
      error, Date.now(), id);
    this.gate = undefined;
  }

  yieldToNewMail(row: Mail) {
    const now = Date.now();
    const another = this.sql.exec(`SELECT id FROM mail
      WHERE state = 'queued' AND import_only = 0 AND next_at <= ?
      AND (? = 1 OR thread_id IS NULL) LIMIT 1`, now, row.import_only).next().value;
    if (another) this.defer(row.id, now + 1);
    return !!another;
  }

  defer(id: number, next: number) {
    this.sql.exec('UPDATE mail SET next_at = ? WHERE id = ?', next, id);
  }

  fail(id: number, error: string, next: number | null) {
    this.sql.exec('UPDATE mail SET state = ?, attempts = attempts + 1, next_at = ?, error = ? WHERE id = ?',
      next === null ? 'failed' : 'queued', next ?? Date.now(), error, id);
  }

  reimport(entryId: string, deleting: ReadonlySet<number>) {
    const row = this.sql.exec<{ id: number }>(`SELECT id FROM mail WHERE state = 'done'
      AND entry_id = ? AND raw_deleted_at IS NULL`, entryId).next().value;
    if (!row || deleting.has(row.id)) return 0;
    this.sql.exec(`UPDATE mail SET state = 'queued', starts = 0, attempts = 0, error = NULL, next_at = ?,
      import_only = (import_direction IS NOT NULL)
      WHERE id = ?`, Date.now(), row.id);
    return 1;
  }

  retry(id?: number) {
    this.gate = undefined;
    this.sql.exec(`UPDATE mail SET state = 'queued', attempts = 0, error = NULL, next_at = ?
      WHERE state = 'failed' AND (? IS NULL OR id = ?)`, Date.now(), id ?? null, id ?? null);
    return this.sql.exec<{ n: number }>('SELECT changes() n').one().n;
  }

  status() {
    const counts: Record<State, number> = { queued: 0, done: 0, duplicate: 0, failed: 0 };
    for (const row of this.sql.exec<{ state: State; n: number }>('SELECT state, COUNT(*) n FROM mail GROUP BY state')) {
      counts[row.state] = row.n;
    }
    const messages = this.sql.exec(`SELECT id, state, attempts, next_at, error, received_at, raw_key,
      CASE WHEN finished_at IS NOT NULL THEN 'reimport' WHEN entry_id IS NOT NULL THEN 'archive'
        WHEN create_at IS NOT NULL THEN 'search'
        WHEN thread_id IS NOT NULL THEN 'upload' ELSE 'parse' END AS stage
      FROM mail WHERE state = 'failed' OR (state = 'queued' AND (attempts > 0 OR starts > 0 OR create_at IS NOT NULL))
      ORDER BY id DESC LIMIT 100`).toArray();
    const imports = this.sql.exec<ImportProgress['imports'][number]>(`SELECT rcpt_to AS mailbox,
      SUM(state = 'queued') AS queued, SUM(state = 'done') AS done,
      SUM(state = 'duplicate') AS duplicate, SUM(state = 'failed') AS failed
      FROM mail WHERE import_direction IS NOT NULL GROUP BY rcpt_to ORDER BY rcpt_to`).toArray();
    const gate = this.gate;
    const importUntil = this.importUntil;
    return {
      gate: gate?.kind === 'wait' && gate.until <= Date.now() ? null : gate ?? null,
      counts, messages, imports, importUntil: importUntil > Date.now() ? importUntil : null,
    };
  }

  private readonly retained = "FROM mail WHERE state IN ('done', 'duplicate') AND raw_deleted_at IS NULL";

  expired(retention: number) {
    return this.sql.exec<{ id: number; raw_key: string }>(
      `SELECT id, raw_key ${this.retained} AND finished_at <= ? ORDER BY finished_at LIMIT 100`, Date.now() - retention,
    ).toArray();
  }

  deleted(id: number) {
    this.sql.exec('UPDATE mail SET raw_deleted_at = ? WHERE id = ?', Date.now(), id);
  }

  next(retention?: number, cleanupAfter = 0) {
    const live = this.first(false)?.next_at ?? Infinity;
    const imported = Math.max(this.first(true)?.next_at ?? Infinity, this.importUntil);
    const finished = retention && this.sql.exec<{ at: number | null }>(`SELECT MIN(finished_at) AS at ${this.retained}`).one().at;
    const expiry = finished != null && retention ? Math.max(finished + retention, cleanupAfter) : Infinity;
    const next = Math.min(live, imported, expiry);
    return next === Infinity ? null : Math.max(next, this.gate?.until ?? 0);
  }
}
