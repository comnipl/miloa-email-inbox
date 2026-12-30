import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { MAX_IMPORT_BYTES } from '@inbox/schema';
import { decodeWords } from 'postal-mime';
import type { SourceMail } from './import';

const names = {
  inbox: ['Inbox', '受信トレイ'],
  sent: ['Sent', 'Sent Mail', '送信済み', '送信済みメール'],
  unread: ['Unread', '未読'],
  starred: ['Starred', 'スター付き'],
  spam: ['Spam', '迷惑メール'],
  trash: ['Trash', 'Bin', 'ゴミ箱'],
  draft: ['Draft', 'Drafts', '下書き'],
  chat: ['Chat', 'Chats', 'チャット'],
};
type Label = keyof typeof names;
const excluded = ['spam', 'trash', 'draft', 'chat'] as const;

export function labelMap(extra: string[] = []) {
  const map = new Map<string, Label>();
  for (const key of Object.keys(names) as Label[]) {
    for (const name of names[key]) map.set(name.toLowerCase(), key);
  }
  for (const value of extra) {
    const [key, ...rest] = value.split('=');
    const name = rest.join('=').trim().toLowerCase();
    if (!key || !Object.hasOwn(names, key) || !name || map.has(name)) throw new Error('invalid_label');
    map.set(name, key as Label);
  }
  return map;
}

export function scanCounts() {
  return {
    labels: new Set<Label>(), labeled: false, defaulted: 0,
    excluded: { spam: 0, trash: 0, draft: 0, chat: 0, oversized: 0 },
    invalid: 0, firstInvalidLine: undefined as number | undefined,
  };
}
type Counts = ReturnType<typeof scanCounts>;

const envelope = /^From (\S+) +(.+)$/;
const timestamp = /^(?:[a-z]{3} +)?([a-z]{3} +\d{1,2} +\d\d:\d\d(?::\d\d)?) +(?:([+-]\d{4}|[a-z]{2,5}) +)?(\d{4})(?: +([+-]\d{4}|[a-z]{2,5}))?$/i;

function separator(line: string) {
  const match = envelope.exec(line);
  if (!match) return;
  const date = timestamp.exec(match[2]!.trim());
  if (date) return Date.parse(`${date[1]} ${date[3]} ${date[2] ?? date[4] ?? 'UTC'}`);
  if (match[1]!.includes('@') || match[1] === '-') return NaN;
}

function invalid(counts: Counts, line: number) {
  counts.invalid++;
  counts.firstInvalidLine ??= line;
  return undefined;
}

class Message {
  private header = true;
  private field = '';
  private headerSize = 0;
  private fields = new Map<string, string>();
  private hasHeader = false;
  private broken = false;
  private raw = Buffer.alloc(0);
  private size = 0;
  private lastBlank = false;

  constructor(readonly line: number, readonly time: number) {}

  private keepHeader(line: string) {
    if (!line) {
      this.header = false;
      return true;
    }
    this.headerSize += line.length + 2;
    if (this.headerSize > MAX_IMPORT_BYTES) {
      this.broken = true;
      return false;
    }
    if (/^[ \t]/.test(line)) {
      if (!this.field) this.broken = true;
      const previous = this.fields.get(this.field);
      if (previous !== undefined) this.fields.set(this.field, previous + ' ' + line.trimStart());
    } else {
      const match = /^([!-9;-~]+):/.exec(line);
      if (!match) {
        this.broken = true;
        return false;
      }
      this.field = match[1]!.toLowerCase();
      const value = line.slice(match[0].length);
      if (this.field === 'x-gmail-labels') {
        this.fields.set(this.field, [this.fields.get(this.field), value].filter(Boolean).join(','));
      } else if (['received', 'date', 'status', 'x-mozilla-status'].includes(this.field)) {
        if (this.fields.has(this.field)) this.field = 'ignored';
        else this.fields.set(this.field, value);
      }
    }
    if (this.field === 'x-gmail-labels' || this.field === 'x-gm-thrid') return false;
    this.hasHeader = true;
    return true;
  }

  append(line: string, newline: boolean) {
    if (this.size > MAX_IMPORT_BYTES + 2 || this.broken) return;
    if (this.header) {
      if (!this.keepHeader(line)) return;
    } else {
      this.lastBlank = !line && newline;
      if (/^>+From /.test(line)) line = line.slice(1);
    }
    const end = this.size + line.length + (newline ? 2 : 0);
    if (end <= MAX_IMPORT_BYTES + 2) {
      if (end > this.raw.length) {
        const next = Buffer.allocUnsafe(Math.min(MAX_IMPORT_BYTES + 2, Math.max(1024, end, this.raw.length * 2)));
        this.raw.copy(next, 0, 0, this.size);
        this.raw = next;
      }
      this.raw.write(line, this.size, 'latin1');
      if (newline) this.raw.write('\r\n', end - 2);
    }
    this.size = end;
  }

  finish(counts: Counts, map: Map<string, Label>, sent: boolean): SourceMail | undefined {
    const value = this.fields.get('x-gmail-labels');
    const labels = new Set<Label>();
    if (value !== undefined) {
      counts.labeled = true;
      const decoded = decodeWords(Buffer.from(value, 'latin1').toString());
      for (const name of decoded.split(',')) {
        const key = map.get(name.trim().replace(/^"(.*)"$/, '$1').toLowerCase());
        if (key) { labels.add(key); counts.labels.add(key); }
      }
    }
    if (this.lastBlank) this.size -= 2;
    if (this.size > MAX_IMPORT_BYTES) { counts.excluded.oversized++; return; }
    if (this.header || this.broken || !this.hasHeader) return invalid(counts, this.line);
    const reason = excluded.find(key => labels.has(key));
    if (reason) { counts.excluded[reason]++; return; }

    const received = this.fields.get('received')?.split(';').at(-1);
    const receivedAt = [this.time, Date.parse(received ?? ''), Date.parse(this.fields.get('date') ?? '')].find(Number.isFinite);
    if (receivedAt === undefined) return invalid(counts, this.line);
    const status = this.fields.get('status');
    const mozilla = this.fields.get('x-mozilla-status')?.trim();
    let read = !labels.has('unread');
    if (value === undefined) {
      if (status !== undefined) read = status.includes('R');
      else if (mozilla && /^[0-9a-f]{4}$/i.test(mozilla)) read = Boolean(parseInt(mozilla, 16) & 1);
      else counts.defaulted++;
    }
    const raw = this.raw.subarray(0, this.size);
    return {
      id: createHash('sha256').update(raw).digest('hex'), raw, receivedAt,
      direction: sent || (labels.has('sent') && !labels.has('inbox')) ? 'Outbound' : 'Inbound',
      flags: { read, starred: labels.has('starred'), archived: !labels.has('inbox') },
    };
  }
}

export async function* readMbox(path: string, counts: Counts, map: Map<string, Label>, sent: boolean, highWaterMark = 256 * 1024) {
  let message: Message | undefined;
  let lineNumber = 0;
  let pending = '';
  let candidate: string | undefined;
  function consume(line: string, newline: boolean) {
    lineNumber++;
    if (candidate !== undefined) {
      const previous = candidate;
      candidate = undefined;
      if (/^[!-9;-~]+:/.test(line)) {
        const mail = message?.finish(counts, map, sent);
        message = new Message(lineNumber - 1, NaN);
        message.append(line, newline);
        return mail;
      }
      message?.append(previous, true);
    }
    const time = line.startsWith('From ') ? separator(line) : undefined;
    if (time !== undefined) {
      if (message && Number.isNaN(time) && newline) {
        candidate = line;
        return;
      }
      const mail = message?.finish(counts, map, sent);
      message = new Message(lineNumber, time);
      return mail;
    }
    if (message) message.append(line, newline);
    else if (!counts.invalid) invalid(counts, lineNumber);
  }
  for await (const chunk of createReadStream(path, { highWaterMark, encoding: 'latin1' })) {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      const line = pending + chunk.slice(start, end);
      pending = '';
      const mail = consume(line.endsWith('\r') ? line.slice(0, -1) : line, true);
      if (mail) yield mail;
      start = end + 1;
    }
    if (pending.length <= MAX_IMPORT_BYTES + 2) pending += chunk.slice(start);
  }
  if (pending) {
    const mail = consume(pending, false);
    if (mail) yield mail;
  }
  if (candidate !== undefined) message?.append(candidate, true);
  const last = message?.finish(counts, map, sent);
  if (last) yield last;
  if (!lineNumber) invalid(counts, 1);
}
