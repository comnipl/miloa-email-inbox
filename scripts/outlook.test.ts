import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { IMPORT_METADATA_LENGTH, MAX_IMPORT_BYTES, parseImportMetadata, type ImportMetadata } from '@inbox/schema';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));

const mailbox = 'inbox@example.com';
const worker = 'https://worker.example.com';
const graph = 'https://graph.microsoft.com/v1.0/me';
const folders = graph + '/mailFolders';
const date = '2025-01-02T03:04:05Z';
const mime = 'From: sender@example.com\r\nSubject: private subject\r\n\r\nprivate text';
const argv = process.argv;
const exitCode = process.exitCode;

beforeEach(() => {
  vi.stubEnv('OUTLOOK_CLIENT_ID', 'example-client');
  vi.stubEnv('OUTLOOK_TENANT', undefined);
  vi.stubEnv('WORKER_URL', worker);
  vi.stubEnv('ADMIN_TOKEN', 'example-admin');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function cli(...args: string[]) {
  vi.resetModules();
  vi.mocked(console.error).mockClear();
  vi.mocked(console.log).mockClear();
  process.argv = [...argv.slice(0, 2), '--outlook', '--mailbox', mailbox, ...args];
  process.exitCode = 0;
  await import('./import-mail');
  const stderr = vi.mocked(console.error).mock.calls.flat().join('\n');
  const stdout = vi.mocked(console.log).mock.calls.flat().join('\n');
  expect(stdout + stderr).not.toMatch(/example-admin|secret|private|sender@|inbox@/);
  return { stdout, stderr, code: process.exitCode };
}

const folder = (id: string, childFolderCount = 0) => ({ id, childFolderCount, displayName: '受信トレイ' });
const message = (id: string, flagStatus = 'notFlagged') => ({
  id, flag: { flagStatus }, isDraft: false, isRead: false, receivedDateTime: date, subject: 'private subject',
});
const known = ['inbox', 'sentitems', 'junkemail', 'deleteditems', 'drafts', 'outbox', 'conversationhistory', 'searchfolders'];
const error = (status: number, code = 'private', headers?: HeadersInit) =>
  Response.json({ error: code, error_description: 'secret sender@example.com' }, { status, headers });

function service() {
  const ledger = new Set<string>();
  const requests: Request[] = [];
  const sent: ImportMetadata[] = [];
  const originals: string[] = [];
  const forms: URLSearchParams[] = [];
  const config = {
    mail: mailbox.toUpperCase(), pending: ['authorization_pending'], moved: false, lateMove: false,
    next: graph + '/page?opaque=2', oversized: false, stop: false, deleted: false,
    responses: [] as Response[], refreshFailed: false, peak: 0, elapsed: 0,
    interval: 3, pollElapsed: 0, changes: [] as unknown[], lookup: new Map<string, unknown>(),
    profile: undefined as Response | undefined,
  };
  let active = 0;
  async function respond(req: Request) {
    const { url } = req;
    if (url.startsWith('https://login.microsoftonline.com/')) {
      const form = new URLSearchParams(await req.text());
      forms.push(form);
      if (url.endsWith('/devicecode')) return Response.json({
        device_code: 'secret-device', verification_uri: 'https://signin.example.com', user_code: 'ABC123',
        expires_in: 900, interval: config.interval, message: 'secret',
      });
      const pending = config.pending.shift();
      if (config.pollElapsed) vi.spyOn(Date, 'now').mockReturnValue(Date.now() + config.pollElapsed);
      if (pending) return error(400, pending);
      const refreshing = form.has('refresh_token');
      if (refreshing && config.refreshFailed) return error(400, 'invalid_grant');
      return Response.json({
        access_token: refreshing ? 'secret-renewed' : 'secret-access', refresh_token: 'secret-refresh', expires_in: 3600,
      });
    }
    if (url === worker + '/import/check') {
      const { keys } = await req.json();
      return Response.json({ existing: keys.filter((key: string) => ledger.has(key)) });
    }
    if (url === worker + '/import') {
      if (config.stop && ledger.size === 1) return error(401);
      const body = Buffer.from(await req.arrayBuffer());
      const length = Number(req.headers.get(IMPORT_METADATA_LENGTH));
      const meta = parseImportMetadata(JSON.parse(body.subarray(0, length).toString()));
      ledger.add(meta.key);
      sent.push(meta);
      originals.push(body.subarray(length).toString());
      return Response.json({ accepted: true });
    }
    if (url === worker + '/status') return Response.json({ imports: [], importUntil: null });
    if (url === graph + '?$select=mail,userPrincipalName') return config.profile ?? Response.json({ mail: config.mail });
    const path = url.split('?')[0]!;
    const name = path.split('/').at(-1)!;
    if (known.includes(name)) return Response.json(folder('id-' + name));
    if (path === folders) return Response.json({
      value: known.map(key => folder('id-' + key, 1)), '@odata.nextLink': graph + '/more',
    });
    if (path === graph + '/more') return Response.json({ value: [folder('archive')] });
    if (path === folders + '/id-inbox/childFolders') return Response.json({ value: [folder('child')] });
    if (path === folders + '/id-sentitems/childFolders') return Response.json({ value: [folder('sent-child')] });
    const id = path.split('/').at(-3)!;
    if (name === 'delta') {
      const value = [];
      if (id === 'id-inbox') {
        if (!config.moved) value.push(message('A', 'flagged'));
        return Response.json({ value, '@odata.nextLink': config.next });
      }
      if (id === 'sent-child') value.push(message('sent', 'flagged'));
      if (id === 'archive') {
        value.push(message('moved'), { ...message('draft'), isDraft: true });
        if (config.moved) value.push(message('A'));
      }
      return Response.json({ value, '@odata.deltaLink': graph + '/changes/' + id });
    }
    if (url === graph + '/page?opaque=2') return Response.json({
      value: [message('a', 'complete'), message('removed')], '@odata.deltaLink': graph + '/changes/id-inbox',
    });
    if (path.startsWith(graph + '/changes/')) {
      const value = name === 'id-inbox' ? [{ id: 'removed', '@removed': {} }, ...config.changes] :
        name === 'child' ? [message('moved')] : name === 'archive' ? [{ id: 'moved', '@removed': {} }] : [];
      if (config.lateMove && name === 'sent-child') value.push({ id: 'sent', '@removed': {} });
      return Response.json({ value, '@odata.deltaLink': url });
    }
    if (path.startsWith(graph + '/messages/')) {
      return config.lookup.has(name) ? Response.json(config.lookup.get(name)) : error(404);
    }
    if (url.endsWith('?$select=parentFolderId,isDraft')) {
      return Response.json({ parentFolderId: config.deleted && name === 'A' ? 'id-deleteditems' : id, isDraft: false });
    }
    if (name === '$value') {
      if (config.elapsed) vi.spyOn(Date, 'now').mockReturnValue(Date.now() + config.elapsed);
      if (config.responses.length) return config.responses.shift()!;
      if (config.oversized && path.endsWith('/A/$value')) return new Response(new Uint8Array(MAX_IMPORT_BYTES + 1));
      return new Response(mime);
    }
    return error(404);
  }

  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    const req = new Request(url, init);
    requests.push(req);
    config.peak = Math.max(config.peak, ++active);
    try { return await respond(req); } finally { active--; }
  });
  const downloads = () => requests.filter(req => req.url.endsWith('/$value'));
  return { config, requests, sent, originals, forms, downloads };
}

test('previews only metadata, follows opaque links and prunes excluded folders by ID', async () => {
  const { requests, forms, downloads } = service();
  const result = await cli();
  expect(result.code).toBe(0);
  expect(result.stderr).toMatch(/https:\/\/signin.example.com.*ABC123.*Waiting/);
  expect(forms[0]?.get('scope')?.split(' ').sort()).toEqual(['Mail.Read', 'User.Read', 'offline_access']);
  expect(forms[1]?.get('device_code')).toBe('secret-device');
  expect(requests[0]?.url).toContain('/common/oauth2/v2.0/devicecode');
  expect(vi.mocked(setTimeout).mock.calls).toEqual([[3000], [3000]]);
  expect(JSON.parse(result.stdout).preview).toMatchObject({
    bytes: 'unknown', total: 4, inbound: 3, outbound: 1, existing: 0, sourceFlags: { archived: 2, starred: 2, unread: 4 },
  });
  expect(downloads()).toHaveLength(0);
  expect(requests.filter(r => r.url.startsWith(worker)).map(r => r.url)).toEqual([worker + '/import/check']);
  for (const req of requests.filter(r => r.url.startsWith(graph))) {
    expect(req.headers.get('Prefer')).toBe('IdType="ImmutableId", odata.maxpagesize=100');
    expect(req.url).not.toMatch(/id-(junkemail|deleteditems|outbox|drafts|conversationhistory|searchfolders)\//);
  }
});

test('continues after throttling and token expiry and sends exact MIME with source state', async () => {
  const { config, forms, downloads, sent, originals, requests } = service();
  config.responses.push(error(429, 'busy', { 'Retry-After': '7' }), error(503), error(401));
  vi.stubEnv('OUTLOOK_TENANT', 'consumers');
  const run = await cli('--apply');
  expect(run.code).toBe(0);
  expect(config.peak).toBeLessThanOrEqual(4);
  expect(vi.mocked(setTimeout).mock.calls.slice(-2)).toEqual([[7000], [2000]]);
  expect(requests[0]?.url).toContain('/consumers/');
  expect(forms.at(-1)?.get('refresh_token')).toBe('secret-refresh');
  expect(downloads()[3]?.headers.get('Authorization')).toBe('Bearer secret-renewed');
  expect(originals).toEqual(Array(4).fill(mime));
  expect(sent[0]).toEqual({
    mailbox, key: createHash('sha256').update(mailbox + '\0A').digest('hex'), receivedAt: Date.parse(date),
    direction: 'Inbound', state: { read: false, starred: true, archived: false },
  });
  expect(sent[1]?.state).toEqual({ read: false, archived: false, starred: false });
  expect(sent).toContainEqual(expect.objectContaining({ direction: 'Outbound', state: { read: true, archived: true, starred: true } }));
  expect(downloads().at(-1)?.url).toContain('/child/messages/moved/');
  expect(requests.filter(r => r.url.startsWith(worker)).every(r => r.headers.get('Authorization') === 'Bearer example-admin')).toBe(true);
});

test('restarts after interruption without downloading a ledger hit even after it moves', async () => {
  const { config, downloads, sent } = service();
  config.stop = true;
  expect((await cli('--apply')).code).toBe(1);
  expect(sent).toHaveLength(1);
  config.stop = false;
  config.moved = true;
  const resumed = await cli('--apply', '--state', 'rules');
  expect(resumed.code).toBe(0);
  expect(resumed.stdout).toContain('"existing":1');
  expect(downloads().filter(req => req.url.endsWith('/A/$value'))).toHaveLength(1);
  expect(sent.slice(1).map(item => item.state)).toEqual(['rules', 'rules', 'rules']);
});

test.each([['authorization_declined', /declined.*try again/i], ['expired_token', /expired.*new code/i]] as const)(
  'gives recovery instructions for %s', async (reason, expected) => {
    const { config, requests } = service();
    config.pending.push(reason);
    const result = await cli('--apply');
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(expected);
    expect(requests.every(req => req.url.endsWith('/token') || req.url.endsWith('/devicecode'))).toBe(true);
  });

test('rejects mismatched accounts and foreign paging links before any upload', async () => {
  const { config, requests } = service();
  config.mail = 'sender@example.com';
  expect((await cli('--apply')).stderr).toContain('--mailbox');
  config.mail = mailbox;
  config.next = 'https://other.example.com/page';
  expect((await cli('--apply')).code).toBe(1);
  expect(requests.some(req => req.url.startsWith(worker) || req.url.startsWith('https://other.example.com'))).toBe(false);
});

test('counts oversized MIME and keeps sending the rest', async () => {
  const { config, sent } = service();
  config.oversized = true;
  const result = await cli('--apply');
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('"oversized":1');
  expect(sent).toHaveLength(3);
});

test('does not download a message moved to deleted items after the scan', async () => {
  const { config, downloads, sent } = service();
  config.deleted = true;
  const result = await cli('--apply');
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('"failed":1');
  expect(downloads().some(req => req.url.endsWith('/A/$value'))).toBe(false);
  expect(sent).toHaveLength(3);
});

test('stops on failed refresh and never prints the service error body', async () => {
  const { config, downloads } = service();
  config.refreshFailed = true;
  config.responses.push(error(401));
  expect((await cli('--apply')).stderr).toContain('sign-in failed');
  expect(downloads()).toHaveLength(1);
});

test('refreshes an expired access token before the next download', async () => {
  const { config, downloads } = service();
  config.elapsed = 3600_000;
  expect((await cli('--apply')).code).toBe(0);
  expect(downloads()[0]?.headers.get('Authorization')).toBe('Bearer secret-access');
  expect(downloads()[1]?.headers.get('Authorization')).toBe('Bearer secret-renewed');
});

test('status needs only the Worker and mbox options cannot be combined with Outlook', async () => {
  const { requests } = service();
  vi.stubEnv('OUTLOOK_CLIENT_ID', undefined);
  expect((await cli('--status')).code).toBe(0);
  expect((await cli('--status', '--apply')).stderr).toContain('Usage');
  for (const arg of ['--sent', 'file.mbox', '--label=sent=Sent']) expect((await cli(arg)).stderr).toContain('Usage');
  expect((await cli()).stderr).toContain('OUTLOOK_CLIENT_ID');
  expect(requests.map(req => req.url)).toEqual([worker + '/status']);
});

test('merges partial changes and resolves missing metadata without downloading MIME during preview', async () => {
  const { config, downloads, requests } = service();
  config.changes.push({ id: 'A', isRead: true }, { id: 'a', flag: { flagStatus: 'flagged' } },
    { id: 'new', isRead: true }, { id: 'draft', isRead: true }, { id: 'gone', isRead: true });
  config.lookup.set('new', { ...message('new'), parentFolderId: 'archive', isRead: true });
  config.lookup.set('draft', { ...message('draft'), parentFolderId: 'archive', isDraft: true });
  const result = await cli();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).preview).toMatchObject({
    total: 5, sourceFlags: { archived: 3, starred: 3, unread: 3 },
  });
  expect(requests.some(req => req.url.startsWith(graph + '/messages/A?'))).toBe(false);
  expect(downloads()).toHaveLength(0);
});

test('resolves moves into already scanned folders and ignores moves into excluded folders', async () => {
  const { config, downloads, sent } = service();
  config.lateMove = true;
  config.lookup.set('sent', { ...message('sent'), parentFolderId: 'id-inbox' });
  config.changes.push({ id: 'a', '@removed': { reason: 'deleted' } });
  config.lookup.set('a', { ...message('a'), parentFolderId: 'id-junkemail' });
  expect((await cli('--apply')).code).toBe(0);
  expect(downloads().some(req => req.url.endsWith('/id-inbox/messages/sent/$value'))).toBe(true);
  expect(downloads().some(req => req.url.endsWith('/a/$value'))).toBe(false);
  expect(sent.map(item => item.direction)).toEqual(['Inbound', 'Inbound', 'Inbound']);
});

test('reports invalid Graph metadata, links and JSON without blaming the Worker', async () => {
  vi.stubEnv('WORKER_URL', undefined);
  vi.stubEnv('ADMIN_TOKEN', undefined);
  const { config } = service();
  config.changes.push({ ...message('A'), receivedDateTime: null });
  expect((await cli()).stderr).toContain('Microsoft Graph');
  config.changes.length = 0;
  config.next = '/relative';
  expect((await cli()).stderr).toContain('Microsoft Graph');
  config.profile = new Response('private text');
  expect((await cli()).stderr).toContain('Microsoft Graph');
});

test('rejects zero polling intervals and stops immediately after a delayed pending response', async () => {
  const { config } = service();
  config.interval = 0;
  expect((await cli()).stderr).toContain('sign-in failed');
  expect(setTimeout).not.toHaveBeenCalled();
  config.interval = 3;
  config.pollElapsed = 901_000;
  expect((await cli()).stderr).toContain('expired');
  expect(vi.mocked(setTimeout).mock.calls).toEqual([[3000]]);
});

test('refreshing after a 401 preserves all three throttling retries', async () => {
  const { config, sent } = service();
  config.responses.push(error(401), error(503), error(429), error(503));
  expect((await cli('--apply')).code).toBe(0);
  expect(vi.mocked(setTimeout).mock.calls.slice(-3)).toEqual([[1000], [2000], [4000]]);
  expect(sent).toHaveLength(4);
});
