import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  IMPORT_METADATA_LENGTH, MAX_IMPORT_BYTES, MAX_IMPORT_KEYS, parseImportCheckResult,
  parseImportMetadata, parseImportProgress, parseImportResult, type ImportMetadata,
} from '@inbox/schema';

export type SourceMail = {
  id: string;
  raw: Buffer | (() => Promise<Buffer | 'oversized'>);
  receivedAt: number;
  direction: ImportMetadata['direction'];
  flags: Exclude<ImportMetadata['state'], 'rules'>;
};
export type State = 'source' | 'archived' | 'rules';

function metadata(mail: SourceMail, mailbox: string, state: State): ImportMetadata {
  const { id, receivedAt, direction, flags } = mail;
  const key = createHash('sha256').update(mailbox + '\0' + id).digest('hex');
  return parseImportMetadata({
    key, mailbox, receivedAt, direction,
    state: state === 'rules' ? 'rules' : direction === 'Outbound' || state === 'archived'
      ? { read: true, archived: true, starred: flags.starred } : flags,
  });
}

export class ImportError extends Error {}
export class ConfigurationError extends ImportError {}

export function retryDelay(response?: Response) {
  const after = response?.headers.get('Retry-After') ?? '';
  return /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
}

export function worker(url: string, token: string) {
  const base = new URL(url);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new ImportError('Check WORKER_URL');
  }
  let nextStatus = 0;
  async function request(path: string, { body, headers, sample }: {
    body?: Buffer<ArrayBuffer>; headers?: Record<string, string>; sample?: boolean;
  }) {
    for (let attempt = 0; ; attempt++) {
      if (path === '/status') {
        if (nextStatus > Date.now()) await setTimeout(nextStatus - Date.now());
        nextStatus = Date.now() + 10_000;
      }
      let response: Response | undefined;
      try {
        response = await fetch(new URL(path, base), {
          method: body ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(120_000),
          headers: { Authorization: 'Bearer ' + token, ...headers }, body,
        });
        if (response.ok) return await response.json();
        await response.body?.cancel();
      } catch {
        response = undefined;
      }
      const status = response?.status;
      if (status === 401) throw new ConfigurationError('HTTP 401. Check ADMIN_TOKEN.');
      if (status === 404) throw new ConfigurationError('HTTP 404. Check WORKER_URL, set ADMIN_TOKEN and update the Worker.');
      const delay = retryDelay(response);
      if (sample && Number.isFinite(delay)) nextStatus = Math.max(nextStatus, Date.now() + delay);
      if (sample || attempt === 3 || (status && status !== 429 && status < 500) || delay > 2_147_483_647) {
        throw new ImportError(status ? 'HTTP ' + status : 'Worker request failed');
      }
      await setTimeout(Number.isFinite(delay) ? Math.max(0, delay) : 1000 * 2 ** attempt);
    }
  }

  return {
    async existing(keys: string[]) {
      const result = await request('/import/check', {
        body: Buffer.from(JSON.stringify({ keys })), headers: { 'Content-Type': 'application/json' },
      });
      return new Set(parseImportCheckResult(result).existing);
    },
    async send(meta: ImportMetadata, raw: Buffer) {
      const prefix = Buffer.from(JSON.stringify(meta));
      const body = Buffer.concat([prefix, raw]);
      parseImportResult(await request('/import', {
        body, headers: {
          'Content-Type': 'application/octet-stream', [IMPORT_METADATA_LENGTH]: String(prefix.length),
          'Content-Length': String(body.length),
        },
      }));
    },
    async status(mailbox: string, sample = false) {
      if (sample && Date.now() < nextStatus) return;
      const { imports, importUntil } = parseImportProgress(await request('/status', { sample }));
      const { queued, done, duplicate, failed } = imports.find(item => item.mailbox === mailbox)
        ?? { queued: 0, done: 0, duplicate: 0, failed: 0 };
      return { queued, done, duplicate, failed, importUntil };
    },
  };
}

type Worker = ReturnType<typeof worker>;

async function* batches(source: AsyncIterable<SourceMail>, mailbox: string, state: State) {
  let batch: { mail: SourceMail; meta: ImportMetadata }[] = [];
  let size = 0;
  for await (const mail of source) {
    const bytes = Buffer.isBuffer(mail.raw) ? mail.raw.length : 0;
    if (batch.length && (batch.length === MAX_IMPORT_KEYS || size + bytes > MAX_IMPORT_BYTES)) {
      yield batch;
      size = 0;
      batch = [];
    }
    batch.push({ mail, meta: metadata(mail, mailbox, state) });
    size += bytes;
  }
  if (batch.length) yield batch;
}

export async function preview(source: AsyncIterable<SourceMail>, mailbox: string, client?: Worker) {
  const counts = { total: 0, bytes: 0 as number | 'unknown', inbound: 0, outbound: 0,
    sourceFlags: { unread: 0, starred: 0, archived: 0 } };
  let first = Infinity;
  let last = -Infinity;
  let existing = 0;
  for await (const batch of batches(source, mailbox, 'source')) {
    const found = await client?.existing(batch.map(item => item.meta.key));
    for (const { mail, meta } of batch) {
      if (found?.has(meta.key)) existing++;
      counts.total++;
      if (typeof counts.bytes === 'number') counts.bytes = Buffer.isBuffer(mail.raw) ? counts.bytes + mail.raw.length : 'unknown';
      if (mail.direction === 'Inbound') counts.inbound++;
      else counts.outbound++;
      if (!mail.flags.read) counts.sourceFlags.unread++;
      if (mail.flags.starred) counts.sourceFlags.starred++;
      if (mail.flags.archived) counts.sourceFlags.archived++;
      first = Math.min(first, mail.receivedAt);
      last = Math.max(last, mail.receivedAt);
    }
  }
  return {
    ...counts, existing: client ? existing : undefined,
    from: counts.total ? new Date(first).toISOString() : undefined,
    to: counts.total ? new Date(last).toISOString() : undefined,
  };
}

function eta(elapsed: number, completed: number, remaining: number) {
  if (elapsed > 0 && completed > 0 && remaining > 0) return Math.ceil(remaining * elapsed / completed / 1000);
}

export async function submit(source: AsyncIterable<SourceMail>, mailbox: string, state: State, client: Worker,
  total: number, report: (line: string, final: boolean) => void) {
  const upload = { sent: 0, existing: 0, failed: 0 };
  let oversized = 0;
  let uploadTime = 0;
  let lastReport = Date.now();
  let lastStatus = lastReport;
  let registration: Awaited<ReturnType<Worker['status']>> | null;
  let baseline: { time: number; complete: number } | undefined;
  let registrationEta: number | undefined;

  async function progress(final: boolean) {
    if (Date.now() - lastStatus >= 10_000 || (final && registration === undefined)) {
      try {
        registration = await client.status(mailbox, true) ?? null;
      } catch (error) {
        if (error instanceof ConfigurationError) throw error;
        registration = null;
      }
      lastStatus = Date.now();
      if (registration) {
        const complete = registration.done + registration.duplicate + registration.failed;
        baseline ??= { time: lastStatus, complete };
        registrationEta = eta(lastStatus - baseline.time, complete - baseline.complete, registration.queued);
      }
    }
    if (!final && Date.now() - lastReport < (process.stdout.isTTY ? 250 : 10_000)) return;
    lastReport = Date.now();
    const attempted = upload.sent + upload.failed + oversized;
    report(JSON.stringify({
      upload: { ...upload, oversized: oversized || undefined, total,
        etaSeconds: eta(uploadTime, attempted, total - attempted - upload.existing) },
      registration: registration && { ...registration, sampledAt: lastStatus, etaSeconds: registrationEta },
    }), final);
  }

  for await (const batch of batches(source, mailbox, state)) {
    const found = await client.existing(batch.map(item => item.meta.key));
    for (const { mail, meta } of batch) {
      if (found.has(meta.key)) upload.existing++;
      else {
        const start = Date.now();
        try {
          const raw = Buffer.isBuffer(mail.raw) ? mail.raw : await mail.raw();
          if (raw === 'oversized') oversized++;
          else {
            await client.send(meta, raw);
            upload.sent++;
            found.add(meta.key);
          }
        } catch (error) {
          if (error instanceof ConfigurationError) throw error;
          upload.failed++;
        }
        uploadTime += Date.now() - start;
      }
      await progress(false);
    }
  }
  await progress(true);
  return upload;
}
