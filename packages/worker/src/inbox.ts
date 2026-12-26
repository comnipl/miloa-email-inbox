import { DurableObject } from 'cloudflare:workers';
import { parseEmailIds, parseWorkerConfig, type EmailIds, type WorkerConfig } from '@inbox/schema';
import { draft, type HashedPart } from './entry';
import type { Env } from './index';
import { Ledger, type Mail, type Receipt } from './ledger';
import { errorName, Failure, Miloa } from './miloa';
import { parseMail, type ParsedMail } from './parseMail';

const json = (value: unknown): unknown => typeof value === 'string' ? JSON.parse(value) : value;
const minute = 60_000;

export class Inbox extends DurableObject<Env> {
  private readonly ledger = new Ledger(this.ctx.storage);

  async register(receipt: Receipt) {
    this.ledger.register(receipt);
    await this.ctx.storage.setAlarm(Math.max(Date.now(), this.ledger.gate?.until ?? 0));
  }

  status() {
    return this.ledger.status();
  }

  async retry(id?: number) {
    const retried = this.ledger.retry(id);
    await this.ctx.storage.setAlarm(Date.now());
    return retried;
  }

  async alarm() {
    const storage = this.ctx.storage;
    await storage.setAlarm(Date.now() + 5 * minute);
    const gate = this.ledger.gate;
    if (gate && gate.until > Date.now()) {
      await storage.setAlarm(gate.until);
      return;
    }
    let config: WorkerConfig;
    let ids: EmailIds;
    let api: Miloa;
    try {
      config = parseWorkerConfig(json(this.env.INBOX_CONFIG));
      ids = parseEmailIds(json(this.env.EMAIL_IDS));
      api = new Miloa(this.env, ids);
    } catch {
      await this.fail(new Failure('config', 'pause', 'invalid_config'));
      await storage.setAlarm(this.ledger.gate!.until);
      return;
    }

    const row = this.ledger.start();
    if (row) {
      await storage.sync();
      try {
        await this.advance(row, config, ids, api);
      } catch (error) {
        await this.fail(error instanceof Failure ? error : new Failure('internal', 'retry', errorName(error)), row);
      }
      this.ledger.resetStarts(row.id);
    } else {
      this.ledger.gate = undefined;
    }

    const retention = config.rawRetentionDays && config.rawRetentionDays * 86_400_000;
    let cleanupAfter = 0;
    if (retention) {
      const expired = this.ledger.expired(retention);
      if (expired.length) {
        try {
          await this.env.RAW.delete(expired.map(row => row.raw_key));
          for (const { id } of expired) this.ledger.deleted(id);
        } catch {
          console.error(new Failure('cleanup', 'retry', 'delete_failed').report());
          cleanupAfter = Date.now() + 30_000;
        }
      }
    }
    const next = this.ledger.next(retention, cleanupAfter);
    if (next === null) await storage.deleteAlarm();
    else await storage.setAlarm(next);
  }

  private async advance(row: Mail, config: WorkerConfig, ids: EmailIds, api: Miloa) {
    const { id } = row;
    if (row.entry_id) return this.finish(api, id, row.entry_id, !!row.archive);
    const uncertain = row.create_at !== null;
    if (row.create_at !== null) {
      const until = row.create_at + minute;
      if (Date.now() < until) return this.ledger.defer(id, until);
    }
    // Search ignores fields and tags it cannot see, and create drops values of unknown fields.
    await api.checkSchema();
    if (uncertain) {
      const entry = await api.search(row, row.received_at);
      if (entry) {
        this.ledger.created(id, entry);
        return this.finish(api, id, entry, !!row.archive);
      }
    }
    let raw: ArrayBuffer;
    try {
      const object = await this.env.RAW.get(row.raw_key);
      if (!object) throw new Failure('raw', 'reject', 'raw_missing');
      raw = await object.arrayBuffer();
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure('raw', 'retry', 'read_failed');
    }
    const includeRawEml = config.rawEml === 'always';
    let parsed: ParsedMail;
    try {
      // Three attempts that never returned suggest that this message exhausts the isolate.
      parsed = await parseMail(raw, { includeRawEml, headersOnly: row.starts > 3 });
    } catch (error) {
      console.error(JSON.stringify({ stage: 'parse', code: errorName(error), id }));
      parsed = await parseMail(raw, { headersOnly: true });
    }
    const identity = this.ledger.identify(row, config, parsed);
    if (!identity) return;
    const entry = await draft(parsed, raw, row, identity, config, ids);
    const upload = async (part: HashedPart) => {
      const previous = this.ledger.file(id, part.hash);
      if (previous) return previous;
      const uploaded = await api.upload(part);
      if (uploaded) this.ledger.saveFile(id, part.hash, uploaded);
      return uploaded;
    };
    const files = new Map<string, string>();
    let incomplete = entry.incomplete;
    for (const part of entry.files) {
      const file = await upload(part);
      if (file) files.set(part.hash, file);
      else incomplete = true;
    }
    const rawEml = incomplete ? await upload(await entry.original()) : undefined;
    let tagError: string | undefined;
    for (;;) {
      const payload = entry.create(files, rawEml, tagError);
      this.ledger.creating(id, entry.archive);
      let result: { id: string };
      try {
        result = await api.create(payload);
      } catch (error) {
        if (error instanceof Failure && error.refused) {
          // A refusal says nothing about an earlier create whose answer was lost.
          if (!uncertain) this.ledger.clearCreate(id);
          const permanent = error.kind === 'pause' || error.kind === 'reject';
          if (!tagError && entry.tags.length && permanent && error.status !== 401) {
            tagError = error.code;
            continue;
          }
        }
        throw error;
      }
      this.ledger.created(id, result.id);
      return this.finish(api, id, result.id, entry.archive);
    }
  }

  private async finish(api: Miloa, id: number, entry: string, archive: boolean) {
    if (archive) {
      try {
        await api.archive(entry);
      } catch (error) {
        if (!(error instanceof Failure) || !error.refused || error.status === 401 || error.status === 429) throw error;
        if (error.status !== 404) {
          console.error(error.report(id));
          this.ledger.done(id, error.report(id));
          await api.warn(entry, error.code).catch(() => undefined);
          return;
        }
      }
    }
    this.ledger.done(id);
  }

  private async fail(error: Failure, row?: Mail) {
    const report = error.report(row?.id);
    const gate = this.ledger.gate;
    const waits = gate?.kind === 'wait' ? gate.count : 0;
    const attempts = row?.attempts ?? 0;
    const after = (count: number, limit: number) => Date.now() + Math.min(limit * minute, 30_000 * 2 ** count);
    const until = error.kind === 'pause' ? Date.now() + 15 * minute
      : error.until ?? after(error.kind === 'wait' ? waits : attempts, 60);
    if (row) {
      if (error.fileId) this.ledger.forgetFile(row.id, error.fileId);
      // A short Retry-After must not let one message that always overloads the server spin.
      const next = error.kind === 'wait' ? Math.max(until, after(attempts, 5)) : until;
      this.ledger.fail(row.id, report, error.kind === 'reject' ? null : next);
    }
    if (error.kind === 'wait') this.ledger.gate = { kind: 'wait', count: waits + 1, until, error: report };
    else if (error.kind === 'pause') this.ledger.gate = { kind: 'pause', until, error: report };
    else this.ledger.gate = undefined;
    console.error(report);
    const stopped = error.kind === 'reject' || (error.kind === 'pause' && gate?.kind !== 'pause');
    if (!stopped && attempts !== 7) return;
    const { ALERT_EMAIL, ALERT_FROM, ALERT_TO } = this.env;
    const kv = this.ctx.storage.kv;
    if (!ALERT_EMAIL || !ALERT_FROM || !ALERT_TO || Date.now() - (kv.get<number>('alert') ?? 0) < 60 * minute) return;
    kv.put('alert', Date.now());
    try {
      await ALERT_EMAIL.send({ from: ALERT_FROM, to: ALERT_TO, subject: 'Inbox import failure', text: report });
    } catch {
      console.error(JSON.stringify({ stage: 'alert', code: 'send_failed' }));
    }
  }
}
