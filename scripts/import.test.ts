import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { IMPORT_METADATA_LENGTH, parseImportMetadata, type ImportMetadata } from '@inbox/schema';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { submit, worker, type SourceMail } from './import';

const dir = await mkdtemp(join(tmpdir(), 'import-mail-'));
const path = join(dir, 'input.mbox');
const mailbox = 'inbox@example.com';
const record = (subject: string, labels: string) => `From 123@example.com Thu Jan  2 03:04:05 +0900 2025
From: sender@example.com
Subject: ${subject}
X-Gmail-Labels: ${labels}

>From private text

`;

const routes: string[] = [];
const sent: ImportMetadata[] = [];
const originals: Buffer[] = [];
const ledger = new Set<string>();
let responses: number[] = [];
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  routes.push(req.method + ' ' + req.url);
  expect(req.headers.authorization).toBe('Bearer example-token');
  if (req.url === '/status') {
    res.end(JSON.stringify({ importUntil: null, imports: [{ mailbox, queued: 0, done: ledger.size, duplicate: 0, failed: 0 }] }));
  } else if (req.url === '/import/check') {
    const keys: string[] = JSON.parse(body.toString()).keys;
    expect(keys.length).toBeLessThanOrEqual(100);
    res.end(JSON.stringify({ existing: keys.filter(key => ledger.has(key)) }));
  } else if (req.url === '/import') {
    expect(Number(req.headers['content-length'])).toBe(body.length);
    const size = Number(req.headers[IMPORT_METADATA_LENGTH.toLowerCase()]);
    const meta = parseImportMetadata(JSON.parse(body.subarray(0, size).toString()));
    originals.push(body.subarray(size));
    sent.push(meta);
    const status = responses.shift() ?? 200;
    if (status === 200) ledger.add(meta.key);
    res.writeHead(status, { 'Retry-After': '0' });
    res.end(JSON.stringify({ accepted: true }));
  } else res.writeHead(404).end();
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;

beforeEach(() => {
  sent.length = originals.length = routes.length = 0;
  ledger.clear();
  responses = [];
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
afterAll(async () => {
  server.close();
  await rm(dir, { recursive: true });
});

async function cli(...args: string[]) {
  const run = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/import-mail.ts', '--mailbox', mailbox, ...args], {
    env: { ...process.env, WORKER_URL: url, ADMIN_TOKEN: 'example-token' },
  }).then(result => ({ ...result, code: 0 }), (error: { stdout: string; stderr: string; code: number }) => error);
  expect(run.stdout + run.stderr).not.toMatch(/sender@|private text|example-token|private subject|CustomName/);
  return run;
}

test('preview only checks keys and status only reads the selected mailbox', async () => {
  await writeFile(path, Array.from({ length: 101 }, (_, i) => record('private subject' + i, 'Inbox,Unread')).join(''));
  const result = await cli(path);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('"unread":101');
  expect(result.stdout).toContain('"existing":0');
  expect(routes).toEqual(['POST /import/check', 'POST /import/check']);
  expect((await cli('--status')).stdout).toContain('"done":0');
  expect(routes.at(-1)).toBe('GET /status');
});

test('validates every file before sending and supports extra label names', async () => {
  const other = join(dir, 'other.mbox');
  await writeFile(path, record('private subject', 'Inbox'));
  await writeFile(other, record('other', 'CustomName'));
  expect((await cli(path, other, '--apply')).code).toBe(1);
  expect(routes).toEqual([]);
  expect((await cli(path, other, '--label', 'trash=CustomName', '--apply')).code).toBe(0);
  expect(sent).toHaveLength(1);
  expect(originals[0]?.toString()).toBe('From: sender@example.com\r\nSubject: private subject\r\n\r\nFrom private text\r\n');
  await writeFile(other, 'bad\n');
  expect((await cli(path, other, '--apply')).stdout).toContain('"firstInvalidLine":1');
  expect(sent).toHaveLength(1);
});

test('resumes from the ledger after stopping, including a relabeled export', async () => {
  await writeFile(path, record('one', 'Inbox') + record('two', 'Sent') + record('three', 'Unread'));
  responses = [200, 401];
  const stopped = await cli(path, '--apply');
  expect(stopped.code).toBe(1);
  expect(stopped.stderr).toContain('ADMIN_TOKEN');
  expect(sent).toHaveLength(2);
  await writeFile(path, record('one', 'Starred') + record('two', 'Sent') + record('three', 'Unread'));
  const resumed = await cli(path, '--apply');
  expect(resumed.code).toBe(0);
  expect(resumed.stdout).toContain('"existing":1');
  expect(resumed.stdout).toContain('"sent":2');
  expect(sent[2]!.key).toBe(sent[1]!.key);
  expect(ledger.size).toBe(3);
  expect((await cli(path)).stdout).toContain('"existing":3');
  expect(sent).toHaveLength(4);
});

test('retries 429 and 5xx with identical bytes, counts individual failures and stops on 404', async () => {
  await writeFile(path, record('one', 'Inbox') + record('two', 'Sent') + record('three', 'Unread'));
  responses = [429, 503, 200, 400, 200];
  const result = await cli(path, '--apply');
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('"sent":2,"existing":0,"failed":1');
  expect(originals[0]).toEqual(originals[2]);
  expect(sent[0]).toEqual(sent[2]);
  ledger.clear();
  responses = [404];
  expect((await cli(path, '--apply')).stderr).toContain('update the Worker');
  expect(sent).toHaveLength(6);
});

async function* source(archived = false): AsyncGenerator<SourceMail> {
  for (const direction of ['Inbound', 'Outbound'] as const) {
    yield { id: direction, raw: Buffer.from('Subject: test\r\n\r\n'), receivedAt: 1, direction,
      flags: { read: false, starred: true, archived } };
  }
}

test.each([
  ['source', true, { read: false, archived: true, starred: true }],
  ['source', false, { read: false, archived: false, starred: true }],
  ['inbox', true, { read: true, archived: false, starred: true }],
  ['archived', false, { read: true, archived: true, starred: true }],
  ['rules', false, 'rules'],
] as const)('sends %s state for mail with archived %s in the source', async (state, sourceArchived, inbound) => {
  const client = worker(url, 'example-token');
  const report = vi.fn();
  await submit(source(sourceArchived), mailbox, state, client, 2, report);
  expect(sent.map(m => m.state)).toEqual([
    inbound, state === 'rules' ? 'rules' : { read: true, archived: true, starred: true },
  ]);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]![0]).not.toContain('etaSeconds');
});

test('retries network errors and samples registration at least ten seconds apart', async () => {
  let now = 0;
  const calls: number[] = [];
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const request = vi.fn(async (url: URL) => {
    if (url.pathname === '/status') {
      calls.push(now);
      return Response.json({ importUntil: null, imports: [{ mailbox, done: calls.length, duplicate: 0, failed: 0, queued: 5 }] });
    }
    if (url.pathname === '/import/check') return Response.json({ existing: [] });
    now += 11_000;
    return Response.json({ accepted: true });
  }).mockRejectedValueOnce(new TypeError());
  vi.stubGlobal('fetch', request);
  const report = vi.fn();
  await submit(source(), mailbox, 'source', worker(url, 'test'), 2, report);
  expect(calls).toEqual([11_000, 22_000]);
  expect(report.mock.calls[0]![0]).toContain('"etaSeconds":11');
  expect(report.mock.calls.at(-1)![0]).toContain('"etaSeconds":55');
});

test('reports original flags separately from the selected state', async () => {
  await writeFile(path, record('one', 'Inbox,Unread'));
  const result = await cli(path, '--state', 'inbox');
  const summary = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
  expect(summary).toMatchObject({ preview: { sourceFlags: { unread: 1, archived: 0 } }, state: 'inbox' });
});

test('a failed status sample does not interrupt uploads or delay them for retries', async () => {
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const times: number[] = [];
  vi.stubGlobal('fetch', async (url: URL) => {
    if (url.pathname === '/status') {
      times.push(now);
      return new Response(null, { status: 503, headers: { 'Retry-After': '60' } });
    }
    if (url.pathname === '/import/check') return Response.json({ existing: [] });
    now += 11_000;
    return Response.json({ accepted: true });
  });
  const report = vi.fn();
  expect(await submit(source(), mailbox, 'source', worker(url, 'test'), 2, report)).toMatchObject({ sent: 2 });
  expect(times).toEqual([11_000]);
  expect(JSON.parse(report.mock.calls.at(-1)![0])).toMatchObject({ upload: { sent: 2 }, registration: null });
});

test('reports the age of the last sample and excludes ledger hits from upload speed', async () => {
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  async function* resumed() {
    for await (const mail of source()) {
      for (let i = 0; i < 10; i++) yield { ...mail, id: mail.id + i };
    }
  }
  const client = worker(url, 'test');
  vi.spyOn(client, 'existing').mockImplementation(async keys => {
    now += 9000;
    return new Set(keys.slice(0, 18));
  });
  vi.spyOn(client, 'send').mockImplementation(async () => { now += 1000; });
  vi.spyOn(client, 'status').mockResolvedValue({ queued: 1, done: 18, failed: 0, duplicate: 0, importUntil: null });
  const report = vi.fn();
  await submit(resumed(), mailbox, 'source', client, 20, report);
  expect(JSON.parse(report.mock.calls[0]![0]).upload).toEqual({ sent: 1, existing: 18, failed: 0, total: 20, etaSeconds: 1 });
  expect(JSON.parse(report.mock.calls.at(-1)![0]).registration.sampledAt).toBe(10_000);
  expect(client.status).toHaveBeenCalledTimes(1);
});
