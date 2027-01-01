import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_IMPORT_BYTES } from '@inbox/schema';
import { afterAll, expect, test } from 'vitest';
import { labelMap, readMbox, scanCounts } from './mbox';

const dir = await mkdtemp(join(tmpdir(), 'mbox-'));
afterAll(() => rm(dir, { recursive: true }));
const path = join(dir, 'input.mbox');
const start = 'From 123@example.com Thu Jan  2 03:04:05 +0900 2025\n';
const subject = 'Subject: example\n';

async function read(size?: number, sent = false) {
  const counts = scanCounts();
  const mail = [];
  for await (const message of readMbox(path, counts, labelMap(), sent, size)) mail.push(message);
  return { counts, mail };
}

test('restores binary originals without Message-ID across envelope, CRLF and UTF-8 chunk boundaries', async () => {
  const encoded = Buffer.from('未読,スター付き').toString('base64');
  const headers = 'From: sender@example.com\r\nSubject: 例\n folded\r\n';
  const first = start + 'X-GM-THRID: 123\n 456\r\n' + headers +
    `X-Gmail-Labels: 受信トレイ,送信済みメール,\r\n =?UTF-8?B?${encoded}?=\n\n` +
    'From the body\r\nFrom 123@example.com here\r\n>From text\n>>From nested\nX-Gmail-Labels: Spam\n';
  const binary = Buffer.from([0xff, 0x80, 0x00]);
  await writeFile(path, Buffer.concat([Buffer.from(first), binary, Buffer.from('\n\n' + start + subject + 'X-Gmail-Labels: Sent\n\nend')]));
  for (const size of [1, 2, 17, 65536]) {
    const { mail, counts } = await read(size);
    expect(counts.invalid).toBe(0);
    expect(mail).toHaveLength(2);
    expect(mail[0]).toMatchObject({
      direction: 'Inbound', receivedAt: Date.parse('2025-01-01T18:04:05Z'),
      flags: { read: false, starred: true, archived: false },
    });
    expect(mail[0]!.raw).toEqual(Buffer.concat([
      Buffer.from('From: sender@example.com\r\nSubject: 例\r\n folded\r\n\r\nFrom the body\r\nFrom 123@example.com here\r\nFrom text\r\n>From nested\r\nX-Gmail-Labels: Spam\r\n'),
      binary, Buffer.from('\r\n'),
    ]));
    expect(mail[1]!.direction).toBe('Outbound');
    expect(mail[1]!.raw.toString()).toBe('Subject: example\r\n\r\nend');
  }
});

test('uses the outer Received before Date, and preserves read status for other mbox files', async () => {
  const broken = 'From - invalid\nDate: 3 Jan 2025 11:00:00 +0000\n';
  await writeFile(path, broken + 'Received: by example.com;\n 2 Jan 2025 11:00:00 +0000\nReceived: 1 Jan 2025 11:00:00 +0000\nStatus: O\n\na\n\n' +
    broken.replace('From -', 'From sender@example.com') + 'X-Mozilla-Status: 0001\n\nb\n' + start + 'X-Mozilla-Status: 0000\n\nc\n' + start + subject + '\nd\n');
  const { mail, counts } = await read(12, true);
  expect(mail.map(m => m.receivedAt).slice(0, 2)).toEqual([Date.UTC(2025, 0, 2, 11), Date.UTC(2025, 0, 3, 11)]);
  expect(mail.map(m => m.flags.read)).toEqual([false, true, false, true]);
  expect(mail.every(m => m.flags.archived && m.direction === 'Outbound')).toBe(true);
  expect(counts.defaulted).toBe(1);
});

test('counts exclusions, corrupt records and the first bad line', async () => {
  const labels = ['Spam', 'ゴミ箱', 'Drafts', 'チャット', '迷惑メール', 'スパム', 'Trash', '下書き', 'Chats'];
  await writeFile(path, 'junk\n' + labels.map(label => start + subject + 'X-Gmail-Labels: Inbox,' + label + '\n\na\n').join('') +
    start + 'broken\n\na\n' + start + subject);
  const { mail, counts } = await read();
  expect(mail).toHaveLength(0);
  expect(counts).toMatchObject({ invalid: 3, firstInvalidLine: 1, excluded: { spam: 3, trash: 2, draft: 2, chat: 2 } });
});

test('applies the size limit after normalization and recovers after a long line', async () => {
  const body = 'x'.repeat(MAX_IMPORT_BYTES - 'Subject: example\r\n\r\n\r\n'.length);
  await writeFile(path, start + subject + '\n' + body + '\n\n' + start + subject + '\n' + body + 'x\n\n' + start + subject + '\nok');
  const { mail, counts } = await read();
  expect(counts.excluded.oversized).toBe(1);
  expect(mail.map(m => m.raw.length)).toEqual([MAX_IMPORT_BYTES, 22]);
});

test('reads over 1 GiB without retaining prior messages', { timeout: 90_000 }, async () => {
  const block = Buffer.from(start + subject + '\n' + ('x'.repeat(1023) + '\n').repeat(256) + '\n');
  const file = await open(path, 'w');
  try {
    for (let i = 0; i < 4096; i++) await file.writeFile(block);
  } finally {
    await file.close();
  }
  const before = process.memoryUsage().rss;
  let peak = before;
  let count = 0;
  for await (const mail of readMbox(path, scanCounts(), labelMap(), false)) {
    if (mail.raw.length) count++;
    if (count % 64 === 0) peak = Math.max(peak, process.memoryUsage().rss);
  }
  expect(count).toBe(4096);
  expect(peak - before).toBeLessThan(256 * 1024 ** 2);
});

test('keeps address-like prose followed by a Date header inside the body', async () => {
  const prose = 'text\nFrom bob@example.com wrote\nDate: 2 Jan 2025 11:00:00 +0000\n\nquoted';
  await writeFile(path, start + subject + '\n' + prose);
  const { counts, mail } = await read(1);
  expect(counts.invalid).toBe(0);
  expect(mail).toHaveLength(1);
  expect(mail[0]!.raw.toString()).toContain(prose.replaceAll('\n', '\r\n'));
});

test.each(['From 2 garbage', 'From 2@example.com garbage'])('reports a broken boundary at %s', async line => {
  await writeFile(path, start + subject + '\nbody\n\n' + line + '\nbroken\n\nother');
  const { counts, mail } = await read();
  expect(counts).toMatchObject({ invalid: 1, firstInvalidLine: 6 });
  expect(mail).toHaveLength(1);
  expect(mail[0]!.raw.toString()).toBe('Subject: example\r\n\r\nbody\r\n');
});

test('preserves irregular original headers and still checks labels after them', async () => {
  const headers = 'Subject : example\nno colon\n>From here\n';
  await writeFile(path, start + headers + 'X-Gmail-Labels : Inbox\n\nbody\n\n' +
    start + headers + 'X-Gmail-Labels: Spam\n\nother');
  const { counts, mail } = await read();
  expect(counts).toMatchObject({ invalid: 0, excluded: { spam: 1 } });
  expect(mail).toHaveLength(1);
  expect(mail[0]!.raw.toString()).toBe(headers.replaceAll('\n', '\r\n') + '\r\nbody\r\n');
});

test('detects damaged boundaries even while discarding an oversized message', async () => {
  await writeFile(path, start + subject + '\n' + 'x'.repeat(MAX_IMPORT_BYTES + 100) +
    '\n\nFrom 2@example.com Thu Jan  2 broken\nSubject: second\n\nbody\n\n' + start + subject + '\nok');
  const { counts, mail } = await read();
  expect(counts).toMatchObject({ invalid: 1, firstInvalidLine: 6, excluded: { oversized: 1 } });
  expect(mail).toHaveLength(1);
  expect(mail[0]!.raw.toString()).toBe('Subject: example\r\n\r\nok');
});

test.each(['', '\n'])('detects a damaged separator next to the header block (%#)', async gap => {
  await writeFile(path, start + subject + gap + 'From 2@example.com Thu Jan  2 broken\nSubject: second\n\nbody');
  const { counts, mail } = await read();
  expect(counts).toMatchObject({ invalid: 1, firstInvalidLine: gap ? 4 : 1 });
  expect(mail.map(m => m.raw.toString())).toEqual(gap ? ['Subject: example\r\n\r\n'] : []);
});

test('uses the next date in range and keeps scanning after an out-of-range Date', async () => {
  const bad = 'Thu, 2 Jan 20250 00:00:00 +0000';
  const broken = 'From - unknown\n';
  await writeFile(path, broken + 'Date: ' + bad + '\n\nfirst\n\n' +
    broken + 'Received: by example.com; ' + bad + '\nDate: 2 Jan 2025 00:00:00 +0000\n\nsecond');
  const { counts, mail } = await read();
  expect(counts).toMatchObject({ invalid: 1, firstInvalidLine: 1 });
  expect(mail.map(m => m.receivedAt)).toEqual([Date.UTC(2025, 0, 2)]);
});

test('counts consecutive damaged records and rejects a continuation without any field', async () => {
  await writeFile(path, 'From bad1\nSubject: a\n\na\n\nFrom bad2\nSubject: b\n\nb\n\n' +
    start + ' text\n\nbody\n\n' + start + subject + '\nok');
  const { counts, mail } = await read();
  expect(counts).toMatchObject({ invalid: 3, firstInvalidLine: 1 });
  expect(mail).toHaveLength(1);
});

test('counts another damaged record after a broken header without losing the next message', async () => {
  await writeFile(path, start + subject + 'From 2@example.com broken\nSubject: b\n\nb\n\n' +
    'From damaged\nSubject: c\n\nc\n\n' + start + subject + '\nok');
  const { counts, mail } = await read(7);
  expect(counts).toMatchObject({ invalid: 2, firstInvalidLine: 1 });
  expect(mail.map(m => m.raw.toString())).toEqual(['Subject: example\r\n\r\nok']);
});
