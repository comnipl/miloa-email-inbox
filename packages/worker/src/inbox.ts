import { DurableObject } from 'cloudflare:workers';
import { parseEmailIds, parseWorkerConfig, type EmailIds, type WorkerConfig } from '@inbox/schema';
import { alertMail } from './alert';
import { draft, hashed } from './entry';
import type { Env } from './index';
import { Ledger, type Mail, type Receipt } from './ledger';
import { errorName, Failure, Miloa } from './miloa';
import { parseMail, type MailPart, type ParsedMail } from './parseMail';

const json = (value: unknown): unknown => typeof value === 'string' ? JSON.parse(value) : value;
const minute = 60_000;

export class Inbox extends DurableObject<Env> {
  private readonly ledger = new Ledger(this.ctx.storage);
  private readonly deleting = new Set<number>();

  async reimport(entryId: string) {
    const queued = this.ledger.reimport(entryId, this.deleting);
    if (queued) await this.ctx.storage.setAlarm(Math.max(Date.now(), this.ledger.gate?.until ?? 0));
    return queued;
  }

  existing(keys: string[]) {
    return this.ledger.existing(keys);
  }

  async register(receipt: Receipt) {
    this.ledger.register(receipt);
    if (receipt.direction && this.ledger.importUntil > Date.now()) {
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > this.ledger.importUntil) await this.ctx.storage.setAlarm(this.ledger.importUntil);
      return;
    }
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
        if (error instanceof Failure && error.stage === 'reimport' && error.status === 404) {
          this.ledger.done(row.id, error.report(row.id));
        } else await this.fail(error instanceof Failure ? error : new Failure('internal', 'retry', errorName(error)), row);
      }
      this.ledger.resetStarts(row.id);
    } else if (gate?.kind === 'pause') {
      this.ledger.gate = undefined;
    }

    const retention = config.rawRetentionDays && config.rawRetentionDays * 86_400_000;
    let cleanupAfter = 0;
    if (retention) {
      const expired = this.ledger.expired(retention);
      if (expired.length) {
        try {
          for (const row of expired) this.deleting.add(row.id);
          await this.env.RAW.delete(expired.map(row => row.raw_key));
          for (const { id } of expired) this.ledger.deleted(id);
        } catch {
          console.error(new Failure('cleanup', 'retry', 'delete_failed').report());
          cleanupAfter = Date.now() + 30_000;
        } finally {
          this.deleting.clear();
        }
      }
    }
    const next = this.ledger.next(retention, cleanupAfter);
    if (next === null) await storage.deleteAlarm();
    else await storage.setAlarm(next);
  }

  private async advance(row: Mail, config: WorkerConfig, ids: EmailIds, api: Miloa) {
    const { id, create_at: createAt, entry_id: entryId, finished_at: finishedAt } = row;
    if (entryId && finishedAt === null) return this.finish(api, id, entryId, !!row.archive);
    const uncertain = !entryId && createAt !== null;
    if (uncertain) {
      const until = createAt + minute;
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
    if (entryId && row.starts > 3) throw new Failure('reimport', 'reject', 'repeated_interruptions');
    const current = entryId ? await api.read(entryId) : undefined;
    if (current && current.id !== entryId) throw new Failure('reimport', 'reject', 'entry_merged');
    if (current && !current.tag_ids.includes(ids.tagId)) throw new Failure('reimport', 'reject', 'email_tag_missing');
    let raw: ArrayBuffer;
    try {
      const object = await this.env.RAW.get(row.raw_key);
      if (!object) throw new Failure('raw', 'reject', 'raw_missing');
      raw = await object.arrayBuffer();
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure('raw', 'retry', 'read_failed');
    }
    const includeRawEml = config.rawEml === 'always' || !!current?.field_values[ids.fields.rawEml];
    let parsed: ParsedMail;
    try {
      const mode = current ? 'reimport' : row.starts === 4 ? 'bodyOnly' : 'normal';
      parsed = await parseMail(raw, { includeRawEml, mode, headersOnly: row.starts > 4 });
    } catch (error) {
      if (current) throw new Failure('reimport', 'reject', 'parse_failed');
      console.error(JSON.stringify({ stage: 'parse', code: errorName(error), id }));
      parsed = await parseMail(raw, { headersOnly: true });
    }
    const identity = this.ledger.identify(row, config, parsed);
    if (!identity) return;
    if ('failedId' in identity) {
      const { stage, code, status }: Pick<Failure, 'stage' | 'code' | 'status'> = JSON.parse(identity.error);
      return this.notify(new Failure(stage, 'reject', code, status), identity.failedId);
    }
    const previousWarnings = current?.field_values[ids.fields.importWarnings];
    if (previousWarnings?.type === 'text') {
      const actions = previousWarnings.value.split('\n').filter(line =>
        line.startsWith('Tags omitted (') || line.startsWith('Archive failed: '));
      parsed = { ...parsed, warnings: [...actions, ...parsed.warnings] };
    }
    const entry = draft(parsed, raw, row, identity, config, ids);
    const reused = new Map<string, MailPart>();
    let sent = 0;
    const upload = async (source: MailPart) => {
      const part = await hashed(source);
      const previous = this.ledger.file(id, part.hash);
      if (previous) {
        reused.set(previous, source);
        return previous;
      }
      const uploaded = await api.upload(part,
        file => this.ledger.saveFile(id, part.hash, file),
        file => this.ledger.forgetFile(id, file));
      if (uploaded) sent++;
      return uploaded;
    };
    const files = new Map<MailPart, string>();
    let incomplete = entry.incomplete;
    for (const part of entry.files) {
      if (sent === 32) {
        if (this.ledger.yieldToNewMail(row)) return;
        sent = 0;
      }
      const file = await upload(part);
      if (file) files.set(part, file);
      else incomplete = true;
    }
    let rawEml = incomplete ? await upload(entry.original) : undefined;
    let tagError: string | undefined;
    for (;;) {
      const payload = entry.create(files, rawEml, tagError);
      let result: { id: string };
      try {
        if (entryId) {
          await api.replaceContentFields(entryId, payload.field_values);
          return this.ledger.done(id);
        }
        this.ledger.creating(id, entry.archive);
        result = await api.create(payload);
      } catch (error) {
        if (!(error instanceof Failure) || !error.refused) throw error;
        // A refusal says nothing about an earlier create whose answer was lost.
        if (!entryId && !uncertain) this.ledger.clearCreate(id);
        const missing = error.fileId;
        const source = missing && reused.get(missing);
        if (missing && source) {
          reused.delete(missing);
          this.ledger.forgetFile(id, missing);
          const replacement = await upload(source);
          for (const [part, file] of files) {
            if (file !== missing) continue;
            if (replacement) files.set(part, replacement);
            else files.delete(part);
          }
          if (rawEml === missing) rawEml = replacement;
          else if (!replacement && !rawEml) rawEml = await upload(entry.original);
          continue;
        }
        const permanent = error.kind === 'pause' || error.kind === 'reject';
        if (!entryId && !tagError && entry.tags.length && permanent && error.status !== 401) {
          tagError = error.code;
          continue;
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
    const delay = (count: number, limit: number) => Math.min(limit * minute, 30_000 * 2 ** count);
    const until = error.kind === 'pause' ? Date.now() + 15 * minute
      : error.until ?? Date.now() + delay(error.kind === 'wait' ? waits : attempts, 60);
    if (row) {
      if (error.fileId) this.ledger.forgetFile(row.id, error.fileId);
      // A short Retry-After must not let one message that always overloads the server spin.
      const next = error.kind === 'wait' ? Math.max(until, Date.now() + delay(attempts, 5)) : until;
      this.ledger.fail(row.id, report, error.kind === 'reject' ? null : next);
    }
    if (error.kind === 'wait') {
      this.ledger.gate = { kind: 'wait', count: waits + 1, until, error: report };
      this.ledger.importUntil = Math.max(this.ledger.importUntil, until + delay(Math.max(waits, attempts), 5));
    } else if (error.kind === 'pause') this.ledger.gate = { kind: 'pause', until, error: report };
    else this.ledger.gate = undefined;
    console.error(report);
    const stopped = error.kind === 'reject' || (error.kind === 'pause' && gate?.kind !== 'pause');
    if (row?.import_only && error.kind !== 'pause') return;
    if (!stopped && attempts !== 7) return;
    await this.notify(error, row?.id);
  }

  private async notify(error: Failure, id?: number) {
    const { ALERT_EMAIL, ALERT_FROM, ALERT_TO } = this.env;
    const kv = this.ctx.storage.kv;
    if (!ALERT_EMAIL || !ALERT_FROM || !ALERT_TO || Date.now() - (kv.get<number>('alert') ?? 0) < 60 * minute) return;
    kv.put('alert', Date.now());
    try {
      await ALERT_EMAIL.send({ from: ALERT_FROM, to: ALERT_TO, ...alertMail(error, id) });
    } catch {
      console.error(JSON.stringify({ stage: 'alert', code: 'send_failed' }));
    }
  }
}
