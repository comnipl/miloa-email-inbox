import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import {
  decodeEmail, IMPORT_METADATA_LENGTH, MAX_IMPORT_BYTES, parseImportCheckResult, parseImportProgress,
  parseImportResult, type ImportMetadata,
} from '@inbox/schema';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import worker, { Inbox } from '../src';
import { Ledger } from '../src/ledger';
import { parseMail, type ParsedMail } from '../src/parseMail';
import { settings } from './worker';
import { Fake, id, ids, type Call } from './fake';

vi.mock('../src/parseMail', () => ({ parseMail: vi.fn() }));
const { parseMail: parseReal } = await vi.importActual<{ parseMail: typeof parseMail }>('../src/parseMail');

const accounts = [
  { name: 'One', address: 'one@example.com', recipients: ['one@example.com'] },
  { name: 'Two', address: 'two@example.com', recipients: ['two@example.com'] },
];
const archive = { all: [{ field: 'account', op: 'exists' }], actions: [{ type: 'archive' }] };
const mail: ParsedMail = {
  subject: 'private subject', fromAddress: 'sender@example.com', body: 'private body', snippet: 'snippet',
  messageId: 'message', headers: [], attachments: [], inlineAssets: [], warnings: [], needsRawEml: false,
};
const part = (filename: string) => ({ filename, contentType: 'text/plain', bytes: new TextEncoder().encode(filename) });
const rich = {
  ...mail, html: '<b>hi</b>', attachments: [part('report')], inlineAssets: [{ ...part('picture'), contentId: 'cid' }],
};
let name: string;
const stub = () => settings.INBOX.getByName(name);
const status = () => stub().status();
const email = (i = 0) => decodeEmail(fake.entries[i]!.field_values, ids);
const logs: string[] = [];
let fake: Fake;
let now: number;

async function receive(key = 'original', rcptTo = 'one@example.com', raw = 'Subject: test\r\n\r\nbody') {
  await settings.RAW.put(key, raw);
  await stub().register({ rawKey: key, rcptTo, mailFrom: 'envelope@example.com', receivedAt: now });
}

async function run(ms = 0) {
  now += ms;
  expect(await runDurableObjectAlarm(stub())).toBe(true);
}

beforeEach(async () => {
  name = 'inbox';
  await reset();
  fake = new Fake();
  now = Date.UTC(2035, 0, 1);
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubGlobal('fetch', fake.fetch);
  vi.mocked(parseMail).mockReset().mockResolvedValue(mail);
  settings.INBOX_CONFIG = { accounts, rules: [] };
  settings.EMAIL_IDS = ids;
  logs.length = 0;
  vi.stubGlobal('console', { ...console, error: (line: string) => logs.push(line) });
});

afterAll(reset);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('recovers a lost create response, even behind an empty search page', async () => {
  fake.loseResponse = fake.emptyPage = true;
  await receive();
  await run();
  expect(fake.entries).toHaveLength(1);
  await run(30_000);
  expect(fake.searches).toHaveLength(0);
  expect((await status()).messages[0]).toMatchObject({ attempts: 1, stage: 'search' });
  await run(30_000);
  expect(fake.searches.map(page => page.cursor)).toEqual([undefined, 'second']);
  expect(fake.searches[0]).toMatchObject({ archived: 'include', include_deleted: true, filter: {
    kind: 'and', conditions: [
      { kind: 'has_tag', tag_id: ids.tagId }, { field_id: ids.fields.account },
      { field_id: ids.fields.receivedAt }, { field_id: ids.fields.messageId },
    ],
  } });
  expect(fake.entries).toHaveLength(1);
  expect((await status()).counts.done).toBe(1);
});

test.each(['create', 'reimport'])('a crash before or after each external call preserves one complete entry (%s)', {
  timeout: 20_000,
}, async mode => {
  settings.INBOX_CONFIG = { accounts, rules: [archive], rawEml: 'always' };
  vi.mocked(parseMail).mockImplementation(async (_, options) => ({ ...rich, needsRawEml: options?.includeRawEml === true }));
  const get = settings.RAW.get.bind(settings.RAW);
  vi.spyOn(settings.RAW, 'get').mockImplementation(key => fake.external('get', () => get(key)));

  async function scenario(n?: number, when?: 'before' | 'after') {
    name = crypto.randomUUID();
    fake = new Fake();
    vi.stubGlobal('fetch', fake.fetch);
    fake.loseResponse = mode === 'create';
    if (mode === 'reimport') vi.mocked(parseMail).mockResolvedValueOnce({ ...mail, body: '', needsRawEml: true });
    await receive();
    if (mode === 'reimport') {
      await run();
      expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
      fake.calls.length = 0;
    }
    let aborted = false;
    let restarted = false;
    const first = await runInDurableObject(stub(), (instance, state) => {
      fake.boundary = async side => {
        // In-process fetch doubles bypass workerd's network output gate.
        if (side === 'before') await state.storage.sync();
        if (fake.calls.length === n && side === when) {
          aborted = true;
          state.abort('simulated crash');
        }
      };
      return instance;
    });
    for (let step = 0; step < 5 && !(await status()).counts.done; step++) {
      try {
        await run(step ? 300_000 : 0);
      } catch (error) {
        if (!aborted || restarted) throw error;
        restarted = true;
        fake.boundary = undefined;
        expect(await runInDurableObject(stub(), instance => instance !== first)).toBe(true);
      }
    }
    expect(restarted).toBe(n !== undefined);
    expect((await status()).counts.done).toBe(1);
    expect(fake.entries).toHaveLength(1);
    expect(fake.entries[0]).toMatchObject({ archived: true, body: '' });
    expect([...fake.files.values()].filter(file => file.data !== undefined)).toHaveLength(5);
    expect(fake.files.get(email().textBody!)).toMatchObject({
      filename: 'body.txt', content_type: 'text/plain; charset=utf-8', data: mail.body,
    });
    const result = email();
    expect(result.inlineAssets?.[0]?.contentId).toBe('cid');
    expect([result.htmlBody, result.attachments?.[0], result.inlineAssets?.[0]?.file, result.rawEml]
      .map(file => file && fake.files.get(file)?.data)).toEqual(['<b>hi</b>', 'report', 'picture', 'Subject: test\r\n\r\nbody']);
    return fake.calls;
  }

  const trace = await scenario();
  expect(new Set(trace)).toEqual(new Set(mode === 'create'
    ? ['schema', 'get', 'link', 'put', 'create', 'search', 'archive']
    : ['schema', 'read', 'get', 'link', 'put', 'fields']));
  for (const [index, call] of trace.entries()) {
    for (const side of ['before', 'after'] as const) {
      try {
        await scenario(index + 1, side);
      } catch (cause) {
        throw new Error(`${side} ${call} #${index + 1}`, { cause });
      }
    }
  }
});

async function deliver(parsed: ParsedMail, key: string, account?: string, raw?: string) {
  vi.mocked(parseMail).mockResolvedValue(parsed);
  await receive(key, account, raw);
  await run();
}

function failOnce(call: Call, status: number, body = {}, headers?: HeadersInit) {
  fake.intercept = current => {
    if (current !== call) return;
    fake.intercept = undefined;
    return Response.json(body, { status, headers });
  };
}

test.each(['tag', 'field'])('losing the %s after an unanswered create pauses instead of creating again', async lost => {
  const tag = fake.tag!;
  fake.loseResponse = true;
  await deliver(mail, 'first');
  fake.tag = lost === 'tag' ? undefined
    : { ...tag, fields: tag.fields.filter(field => field.field_id !== ids.fields.account) };
  await run(60_000);
  expect((await status()).gate?.kind).toBe('pause');
  fake.tag = tag;
  await run(900_000);
  expect(fake.entries).toHaveLength(1);
  expect((await status()).counts.done).toBe(1);
});

test('a later refusal keeps an earlier unanswered create in doubt', async () => {
  fake.loseResponse = true;
  await deliver(mail, 'first');
  const [entry] = fake.entries.splice(0);
  failOnce('create', 403);
  await run(60_000);
  expect((await status()).messages[0]?.stage).toBe('search');
  fake.entries.push(entry!);
  await run(900_000);
  expect(fake.entries).toHaveLength(1);
  expect((await status()).counts.done).toBe(1);
});

test('a finished pause leaves nothing behind when no import follows it', async () => {
  settings.INBOX_CONFIG = '{';
  await deliver(mail, 'first');
  settings.INBOX_CONFIG = { accounts, rules: [] };
  await run(900_000);
  settings.INBOX_CONFIG = '{';
  await deliver(mail, 'again');
  expect((await status()).gate?.kind).toBe('pause');
  settings.INBOX_CONFIG = { accounts, rules: [] };
  await run(900_000);
  expect(await status()).toMatchObject({ gate: null, counts: { done: 1, duplicate: 1 } });
});

test('a pause during cleanup ends without a queued message', async () => {
  settings.INBOX_CONFIG = { accounts, rules: [], rawRetentionDays: 1 };
  await deliver(mail, 'first');
  const config = settings.INBOX_CONFIG;
  settings.INBOX_CONFIG = '{';
  await run(86_400_000);
  expect((await status()).gate?.kind).toBe('pause');
  settings.INBOX_CONFIG = config;
  await run(900_000);
  expect((await status()).gate).toBeNull();
  expect(await settings.RAW.head('first')).toBeNull();
});

test('searches before replacing a failed create', async () => {
  failOnce('create', 502);
  await deliver(mail, 'original');
  await run(60_000);
  expect(fake.calls.filter(call => call !== 'schema')).toEqual(['link', 'put', 'create', 'search', 'create']);
  expect(fake.entries).toHaveLength(1);
});

test('the saved identity survives changes to account resolution and parsing between attempts', async () => {
  failOnce('put', 500);
  await deliver(rich, 'first');
  settings.INBOX_CONFIG = { accounts: [accounts[1]], rules: [] };
  vi.mocked(parseMail).mockResolvedValue({ ...mail, messageId: 'different' });
  await run(30_000);
  expect(email()).toMatchObject({ account: 'One', messageId: 'message' });
  expect(email().importWarnings).toBeUndefined();
  settings.INBOX_CONFIG = { accounts, rules: [] };
  await deliver(mail, 'second');
  expect(fake.entries).toHaveLength(1);
});

test('simultaneous receipts, repeated registration and redelivery after deletion are idempotent', async () => {
  await Promise.all([receive('same'), receive('same'), receive('other')]);
  expect((await status()).counts.queued).toBe(2);
  await run();
  fake.entries[0]!.deleted = true;
  await run();
  await deliver(mail, 'again');
  expect((await status()).counts).toMatchObject({ duplicate: 2, done: 1 });
  await deliver({ ...mail, fromAddress: 'different@example.com' }, 'different');
  expect(fake.entries).toHaveLength(2);
  expect(email(1).receivedAt).not.toBe(email().receivedAt);
  expect(email(1).threadId).not.toBe(email().threadId);
});

test('mail without a Message-ID is recognized when a relay delivers it again', async () => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  const raw = (subject: string, body = 'hello') => `From: a@example.com\r\nSubject: ${subject}\r\n\r\n${body}`;
  for (const [key, content] of Object.entries({
    first: raw('one'), resent: 'Received: from relay\r\n' + raw('one'), subject: raw('two'), body: raw('one', 'bye'),
  })) {
    await receive(key, undefined, content);
    await run();
  }
  expect((await status()).counts).toMatchObject({ duplicate: 1, done: 3 });
});

test.each(['abc', 'acb', 'bac', 'bca', 'cab', 'cba'])('threads a three-generation conversation delivered %s', async order => {
  const family: Record<string, ParsedMail> = {
    a: { ...mail, messageId: 'a' },
    b: { ...mail, messageId: 'b', inReplyTo: 'a' },
    c: { ...mail, messageId: 'c', inReplyTo: 'b', references: ['a', 'b'] },
  };
  for (const key of order) await deliver(family[key]!, key);
  expect(fake.entries).toHaveLength(3);
  expect(email(1).threadId).toBe(email().threadId);
  expect(email(2).threadId).toBe(email().threadId);
});

test('preserves both established threads and scopes references to their account', async () => {
  await deliver(mail, 'one');
  await deliver({ ...mail, messageId: 'other' }, 'two');
  await deliver({ ...mail, messageId: 'bridge', inReplyTo: 'other', references: ['message'] }, 'bridge');
  await deliver({ ...mail, messageId: 'reply', references: ['other', 'message'] }, 'reply');
  await deliver(mail, 'third', 'two@example.com');
  expect(email(2).threadId).toBe(email(1).threadId);
  expect(email(3).threadId).toBe(email().threadId);
  expect(new Set([email().threadId, email(1).threadId, email(4).threadId]).size).toBe(3);
});

test.each([404, 500])('PUT %i retries only the affected mail, allowing later arrivals through', async code => {
  failOnce('put', code);
  await deliver(rich, 'one');
  await deliver({ ...mail, messageId: 'other' }, 'two');
  expect(email().messageId).toBe('other');
  vi.mocked(parseMail).mockResolvedValue(rich);
  await run(30_000);
  expect(email(1).attachments).toHaveLength(1);
  expect((await status()).counts.done).toBe(2);
});

test.each([400, 413, 'max_size'])('upload refusal %s preserves the original with a warning', async code => {
  if (typeof code === 'number') failOnce('put', code);
  else fake.maxSize = 30;
  await deliver({ ...mail, attachments: [part('x'.repeat(50))] }, 'first');
  expect(email().attachments).toEqual([]);
  expect(email().importWarnings).toContain('omitted');
  expect(email().rawEml).toBeDefined();
});

test('no text produces neither an empty file nor an entry body', async () => {
  await deliver({ ...mail, body: '' }, 'empty');
  expect(fake.entries[0]?.body).toBe('');
  expect(email().textBody).toBeUndefined();
  expect(fake.files.size).toBe(0);
});

test('oversized text keeps the other parts and original and reports the omission', async () => {
  fake.maxSize = 30;
  await deliver({ ...rich, body: 'x'.repeat(31) }, 'large');
  expect(email().textBody).toBeUndefined();
  expect(email().htmlBody).toBeDefined();
  expect(email().rawEml).toBeDefined();
  expect(email().importWarnings).toContain('Files were omitted');
});

test('an original over the upload limit is reported', async () => {
  fake.maxSize = 15;
  await deliver({ ...mail, needsRawEml: true }, 'first');
  expect(email().rawEml).toBeUndefined();
  expect(email().importWarnings).toBe('The original was omitted by the upload size limit.');
});

test.each(['file_missing', 'file_not_ready'])('%s invalidates the corresponding uploaded file', async code => {
  failOnce('create', 400, { error: 'entry_rejected', problem: { code, file_id: id(100) } });
  await deliver(rich, 'first');
  await run(30_000);
  expect(email().htmlBody).toBe(id(104));
  expect(email().attachments).toEqual([id(101)]);
  expect(email().inlineAssets?.[0]?.file).toBe(id(102));
});

test.each([429, 503, 'body'])('waits globally on %s and automatically resumes', async code => {
  const until = now + 93_000;
  if (typeof code === 'string') failOnce('create', 429, { retry_after: 93 });
  else failOnce('create', code, {}, { 'Retry-After': code === 429 ? '93' : new Date(until).toUTCString() });
  await deliver(mail, 'first');
  expect((await status()).gate).toMatchObject({ kind: 'wait', until });
  await receive('second');
  vi.mocked(parseMail).mockResolvedValue({ ...mail, messageId: 'other' });
  await run(92_999);
  expect(fake.entries).toHaveLength(0);
  await run(1);
  expect(email().messageId).toBe('other');
  expect((await status()).gate).toBeNull();
  vi.mocked(parseMail).mockResolvedValue(mail);
  await run();
  expect(fake.entries).toHaveLength(2);
});

test.each([401, 403, 404, 'unknown_tag', 'type_mismatch', 'config', 'ids'])('pauses and recovers after %s', async code => {
  if (code === 'config') settings.INBOX_CONFIG = '{';
  else if (code === 'ids') settings.EMAIL_IDS = {};
  else if (typeof code === 'number') failOnce('create', code);
  else failOnce('create', 400, { error: 'entry_rejected', problem: code === 'unknown_tag'
    ? { code } : { code: 'invalid_value', fault: code } });
  await deliver(mail, 'first');
  expect((await status()).gate).toMatchObject({ kind: 'pause', until: now + 900_000 });
  settings.INBOX_CONFIG = JSON.stringify({ accounts, rules: [] });
  settings.EMAIL_IDS = JSON.stringify(ids);
  await run(899_999);
  expect(fake.entries).toHaveLength(0);
  await run(1);
  expect(fake.entries).toHaveLength(1);
  expect((await status()).gate).toBeNull();
});

test.each([400, 403])('a refused tag (%i) falls back to Email and retains all matching actions', async code => {
  const tagId = id(80);
  settings.INBOX_CONFIG = { accounts, rules: [archive, {
    all: [
      { field: 'subject', op: 'contains', value: 'PRIVATE' },
      { field: 'cc', op: 'domain', value: 'EXAMPLE.COM' },
      { field: 'to', op: 'equals', value: 'TWO@EXAMPLE.COM' },
    ],
    actions: [{ type: 'addTag', tagId }, { type: 'star' }],
  }, {
    all: [{ field: 'fromAddress', op: 'domain', value: 'example.com' }],
    actions: [{ type: 'read' }],
  }] };
  failOnce('create', code, { error: 'forbidden' });
  await deliver({ ...mail, cc: ['user@test.com', 'a@example.com'], to: ['one@example.com', 'two@example.com'] }, 'first');
  expect(fake.entries).toHaveLength(1);
  expect(fake.entries[0]).toMatchObject({ archived: true, tag_ids: [ids.tagId] });
  expect(email()).toMatchObject({ read: true, starred: true });
  expect(email().importWarnings).toBe(`Tags omitted (forbidden): ${tagId}`);
});

test('a rule tag with a competing title template leaves the subject intact', async () => {
  const tagId = id(80);
  settings.INBOX_CONFIG = { accounts, rules: [{ ...archive, actions: [{ type: 'addTag', tagId }] }] };
  failOnce('create', 400, { error: 'entry_rejected', problem: { code: 'derive_conflict' } });
  await deliver(mail, 'first');
  expect(fake.entries).toHaveLength(1);
  expect(fake.entries[0]).toMatchObject({ title: mail.subject, tag_ids: [ids.tagId] });
  expect(email()).toMatchObject({ subject: mail.subject, importWarnings: `Tags omitted (derive_conflict): ${tagId}` });
});

test.each([[408, {}], [400, { error: 'entry_rejected', problem: { code: 'file_not_ready' } }]])(
  'a temporary refusal (%i) keeps the rule tags', async (code, body) => {
    const tagId = id(80);
    settings.INBOX_CONFIG = { accounts, rules: [{ ...archive, actions: [{ type: 'addTag', tagId }] }] };
    failOnce('create', code, body);
    await deliver(mail, 'first');
    await run(60_000);
    expect(fake.entries.map(entry => entry.tag_ids)).toEqual([[ids.tagId, tagId]]);
    expect(email().importWarnings).toBeUndefined();
  });

test.each([
  ['0', 1000], ['999999999', 86_400_000], ['Thu, 01 Jan 1970 00:00:00 GMT', 1000],
])('bounds Retry-After %s', async (seconds, wait) => {
  failOnce('link', 503, {}, { 'Retry-After': seconds });
  await deliver(rich, 'first');
  const { gate, messages } = await status();
  expect(gate?.until).toBe(now + wait);
  expect(messages[0]?.next_at).toBe(now + Math.max(wait, 30_000));
});

test('a long snippet alone is not a partial import', async () => {
  await deliver({ ...mail, snippet: 'x'.repeat(2000) }, 'first');
  expect(email().snippet).toHaveLength(1024);
  expect(email().importWarnings).toBeUndefined();
  expect(email().rawEml).toBeUndefined();
});

test('a continuing pause alerts once, and alerts again after recovery', async () => {
  const send = vi.fn();
  Object.assign(settings, { ALERT_EMAIL: { send }, ALERT_FROM: 'alert@example.com', ALERT_TO: 'admin@example.com' });
  try {
    fake.intercept = call => call === 'create' ? new Response(null, { status: 401 }) : undefined;
    await deliver(mail, 'first');
    for (let i = 0; i < 6; i++) await run(900_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      from: 'alert@example.com', to: 'admin@example.com', subject: 'miloa email import paused',
    }));
    fake.intercept = undefined;
    await run(900_000);
    failOnce('create', 401);
    await deliver({ ...mail, messageId: 'other' }, 'second');
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    delete settings.ALERT_EMAIL;
    delete settings.ALERT_FROM;
    delete settings.ALERT_TO;
  }
});

test('domain matching excludes subdomains, message IDs are case-sensitive and every condition is required', async () => {
  settings.INBOX_CONFIG = { accounts, rules: [
    { all: [{ field: 'messageId', op: 'equals', value: 'MESSAGE' }], actions: [{ type: 'archive' }] },
    { all: [{ field: 'fromAddress', op: 'domain', value: 'example.com' }], actions: [{ type: 'read' }] },
    { all: [{ field: 'account', op: 'exists' }, { field: 'cc', op: 'exists' }], actions: [{ type: 'star' }] },
  ] };
  await deliver({ ...mail, cc: [''], fromAddress: 'x@sub.example.com' }, 'one', 'Unknown@Example.net');
  expect(email()).toMatchObject({ account: 'unknown@example.net', read: false, starred: false });
  expect(email().importWarnings).toContain('account');
  expect(fake.entries[0]?.archived).toBeUndefined();
});

test.each([401, 429, 500, 403, 404])('archive %i never recreates the entry', async code => {
  settings.INBOX_CONFIG = { accounts, rules: [archive] };
  failOnce('archive', code, { error: 'forbidden' });
  await deliver({ ...mail, warnings: ['Original warning'] }, 'one');
  if ([401, 429, 500].includes(code)) {
    await run(900_000);
    expect(fake.entries[0]?.archived).toBe(true);
  } else if (code === 403) {
    expect(email().importWarnings).toContain('Original warning\nArchive failed: forbidden');
  } else {
    expect(email().importWarnings).toBe('Original warning');
  }
  expect(fake.entries).toHaveLength(1);
  expect((await status()).counts.done).toBe(1);
});

test.each(['throw', 'abort'])('parser %s falls back to the headers and the original', async mode => {
  const raw = 'Subject: kept\r\nMessage-ID: <kept@example.com>\r\n\r\nbody';
  await receive('original', undefined, raw);
  let crash: (() => void) | undefined;
  vi.mocked(parseMail).mockImplementation(async (bytes, options) => {
    if (options?.headersOnly) return parseReal(bytes, options);
    crash?.();
    throw new Error('private body');
  });
  if (mode === 'abort') {
    for (let i = 0; i < 3; i++) {
      await runInDurableObject(stub(), (_, state) => { crash = () => state.abort('parser crash'); });
      await expect(runDurableObjectAlarm(stub())).rejects.toThrow();
    }
  }
  await run();
  expect(fake.entries[0]).toMatchObject({ title: 'kept', body: '' });
  expect(email()).toMatchObject({ fromAddress: 'envelope@example.com', messageId: 'kept@example.com' });
  expect(email().importWarnings).toBe('Only headers were imported.');
  expect(fake.files.get(email().rawEml!)).toMatchObject({ filename: 'message.eml', data: raw });
  expect(logs.join(' ')).not.toContain('private body');
});

test.each([
  ['From: sender@example.com', '(No Subject)'],
  ['Subject: Monthly\r\n report 📅', 'Monthly report 📅'],
])('imports the parsed subject as both a field and the manual title (%#)', async (header, subject) => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  await receive('original', undefined, header + '\r\n\r\nbody');
  await run();
  expect(email().subject).toBe(subject);
  expect(fake.entries[0]?.title).toBe(subject);
});

test('keeps field values and the title within the entry limits', async () => {
  await deliver({
    ...mail, subject: '😀'.repeat(1300), references: Array(80).fill('日'.repeat(1024)),
    to: ['one@example.com'], cc: ['two@example.com'], attachments: [part('kept')],
    warnings: ['\u0001'.repeat(5000)],
  }, 'big');
  const { title, field_values } = fake.entries[0]!;
  expect(new TextEncoder().encode(JSON.stringify(field_values)).length).toBeLessThanOrEqual(256 * 1024);
  expect(title).toBe('😀'.repeat(1024));
  expect(email().subject).toBe(title);
  expect(email().references!.length).toBeLessThan(80);
  expect(email()).toMatchObject({ to: ['one@example.com'], cc: ['two@example.com'] });
  expect(email().attachments).toHaveLength(1);
  expect(email().rawEml).toBeDefined();
});

test.each([[undefined, 255], ['x'.repeat(5000), 254]])(
  'a full set of files gives up one slot only when the original must be kept (%#)', { timeout: 20_000 },
  async (fromName, kept) => {
    await deliver({ ...mail, fromName, attachments: Array.from({ length: 255 }, (_, n) => part('report' + n)) }, 'full');
    expect(email().attachments).toHaveLength(kept);
    expect(email().rawEml !== undefined).toBe(kept === 254);
    expect(email().importWarnings?.includes('make room') ?? false).toBe(kept === 254);
  });

test('identical files share a slot while equal bytes with different metadata stay separate', async () => {
  const file = part('file');
  await deliver({ ...mail, attachments: [file, file, { ...file, filename: 'new' }, { ...file, contentType: 'image/png' }] }, 'one');
  expect(email().attachments).toEqual([id(100), id(100), id(101), id(102)]);
});

test('admin authentication, scoped retries, missing raw and redacted failures', async () => {
  const admin = (path: string, token = 'admin', key: string | undefined = 'admin') =>
    worker.fetch(new Request('https://admin.test' + path, {
      method: path.startsWith('/retry') ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token },
    }), { ...settings, ADMIN_TOKEN: key });
  expect((await admin('/status', 'admin', '')).status).toBe(404);
  expect((await admin('/status', 'invalid')).status).toBe(401);
  expect((await admin('/retry', 'invalid')).status).toBe(401);
  expect((await admin('/other')).status).toBe(404);
  expect((await admin('/retry?id=0')).status).toBe(400);
  failOnce('create', 400, {
    error: 'entry_rejected', problem: { code: 'invalid_title' },
    message: [mail.subject, mail.body, mail.fromAddress, settings.MILOA_TOKEN].join(' '),
  });
  await deliver(mail, 'one');
  await receive('two');
  await settings.RAW.delete('two');
  await run();
  const response = await (await admin('/status')).text();
  expect(JSON.parse(response)).toMatchObject({ counts: { failed: 2 } });
  expect(logs).toHaveLength(2);
  const reported = response + logs.join(' ');
  expect(reported).toContain('invalid_title');
  expect(reported).toContain('raw_missing');
  for (const value of ['@example.com', mail.body, mail.subject, settings.MILOA_TOKEN]) expect(reported).not.toContain(value);
  await deliver(mail, 'duplicate');
  expect((await status()).counts.duplicate).toBe(1);
  expect(await (await admin('/retry?id=1')).json()).toEqual({ retried: 1 });
  await run();
  expect((await status()).counts).toMatchObject({ failed: 1, done: 1 });
  expect(await (await admin('/retry')).json()).toEqual({ retried: 1 });
  expect((await status()).counts.queued).toBe(1);
});

test('retention deletes only completed and duplicate originals', async () => {
  settings.INBOX_CONFIG = { accounts, rules: [], rawRetentionDays: 1 };
  await deliver(mail, 'done');
  await deliver(mail, 'duplicate');
  failOnce('create', 413);
  await deliver({ ...mail, messageId: 'bad' }, 'failed');
  await receive('queued');
  vi.mocked(parseMail).mockResolvedValue({ ...mail, messageId: 'retry' });
  failOnce('create', 500);
  await run(86_400_000);
  for (const key of ['done', 'duplicate']) expect(await settings.RAW.head(key)).toBeNull();
  for (const key of ['queued', 'failed']) expect(await settings.RAW.head(key)).not.toBeNull();
  expect((await status()).counts).toEqual({ done: 1, duplicate: 1, failed: 1, queued: 1 });
});

const relay = 'inbox@example.com';
const mailbox = 'me@gmail.example';
const contact = 'contact@example.com';
const forwarding = {
  forwardingRecipients: [relay],
  accounts: [
    { name: 'Contact', address: contact, recipients: [contact] },
    { name: 'Mailbox', address: mailbox, recipients: [mailbox] },
    { name: 'Relay', address: relay, recipients: [relay] },
  ],
  rules: [{ all: [{ field: 'account', op: 'equals', value: 'Contact' }], actions: [{ type: 'star' }] }],
};
const outer = 'X-Forwarded-To: Inbox@Example.com\r\nX-Forwarded-For: me@gmail.example inbox@example.com\r\n';
const inner = 'X-Forwarded-To: me@gmail.example\r\nX-X-Forwarded-For: <Contact@example.com>\r\n <me@gmail.example>\r\n';
const trace = outer + 'Received: by mx.example.com\r\n' + inner;
const resent = 'Resent-From: <contact@example.com>\r\n';
const original = 'From: sender@example.org\r\nMessage-ID: <A@example.org>\r\nDate: 12 Mar 2025 10:00:00 +0000\r\n\r\nHello';

for (const first of ['direct', 'forwarded']) {
  test.each(['done', 'creating', 'failed'])('deduplicates both routes with ' + first + ' first (%s)', async stage => {
    vi.mocked(parseMail).mockImplementation(parseReal);
    settings.INBOX_CONFIG = forwarding;
    const direct = () => receive('direct', contact, original);
    const forwarded = () => receive('forwarded', relay, trace + original);
    const start = first === 'direct' ? direct : forwarded;
    const second = first === 'direct' ? forwarded : direct;
    if (stage === 'creating') {
      fake.boundary = async (side, call) => {
        if (side === 'before' && call === 'create') await second();
      };
    }
    if (stage === 'failed') failOnce('create', 413);
    await start();
    await run();
    if (stage !== 'creating') await second();
    await run();
    expect((await status()).counts.duplicate).toBe(1);
    if (stage === 'failed') {
      expect((await status()).counts.failed).toBe(1);
      expect(fake.entries).toHaveLength(0);
      settings.INBOX_CONFIG = { accounts, rules: [] };
      expect(await stub().retry()).toBe(1);
      await run();
    }
    expect(fake.entries).toHaveLength(1);
    expect(email().account).toBe('Contact');
    expect(email().importWarnings).toBeUndefined();
    if (stage === 'done') expect(email().starred).toBe(true);
  });
}

test('a forwarded parent keeps its account and thread through reimport and a direct reply', async () => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = forwarding;
  await receive('parent', relay, trace + original);
  await run();
  const parent = email();
  expect(parent.account).toBe('Contact');
  settings.INBOX_CONFIG = { accounts, rules: [] };
  expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
  await run();
  expect(email()).toMatchObject({ account: 'Contact', threadId: parent.threadId });
  settings.INBOX_CONFIG = forwarding;
  await receive('direct', contact, original);
  await run();
  expect((await status()).counts.duplicate).toBe(1);
  await receive('reply', contact, 'In-Reply-To: <A@example.org>\r\nMessage-ID: <B@example.org>\r\n\r\nHi');
  await run();
  expect(email(1)).toMatchObject({ account: 'Contact', threadId: parent.threadId });
});

test.each([
  ['Microsoft 365 via Gmail', relay,
    'Received: from mail.gmail.example by mx.example.com\r\n' + outer +
    'Delivered-To: me@gmail.example\r\nReceived: by mail.gmail.example\r\n' +
    'Return-Path: <contact+SRS=abc@example.com>\r\nReceived: from outbound.school.example\r\n' +
    'ARC-Seal: i=1\r\nDKIM-Signature: v=1\r\n' + resent +
    'Received: by mx.school.example\r\nTo: contact@example.com\r\n', 'Contact'],
  ['a direct resend', relay, resent, 'Contact'],
  ['a bare resend address', relay, 'Resent-From: Contact@example.com\r\n', 'Contact'],
  ['a display name', relay, 'Resent-From: School Office <contact@example.com>\r\n', 'Contact'],
  ['a quoted name', relay, 'Resent-From: "Office, School" <contact@example.com>\r\n', 'Contact'],
  ['multiple resends', relay, resent + 'Resent-From: me@gmail.example\r\n', 'Mailbox'],
  ['an unknown inner resend', relay, resent + 'Resent-From: other@example.com\r\n', 'Contact'],
  ['an unknown resend after Gmail', relay, outer + 'Resent-From: other@example.com\r\n', 'Mailbox'],
  ['a resend outside the last pair', relay, resent + outer, 'Mailbox'],
  ['a resend after two pairs', relay, trace + 'Resent-From: me@gmail.example\r\n', 'Mailbox'],
  ['a resend between pairs', relay, outer + 'Resent-From: me@gmail.example\r\n' + inner, 'Contact'],
  ['a missing record before a resend', relay, outer + 'X-Forwarded-To: me@gmail.example\r\n' + resent, 'Mailbox'],
  ['a mismatched hop before a resend', relay, outer + outer + resent, 'Mailbox'],
  ['a malformed hop before a resend', relay, outer.replace('me@', 'bad me@') + resent, 'Relay'],
  ['an orphan before a resend', relay, 'X-X-Forwarded-For: me@gmail.example inbox@example.com\r\n' + resent, 'Relay'],
  ['a break after a resend', relay, outer + resent + outer, 'Mailbox'],
  ['multiple resend addresses', relay, 'Resent-From: other@example.com, Contact <contact@example.com>\r\n', 'Relay'],
  ['a malformed resend', relay, 'Resent-From: <contact@example.com> extra\r\n', 'Relay'],
  ['an unrelated envelope', mailbox, resent, 'Mailbox'],
  ['unrelated headers', relay, 'Return-Path: <contact@example.com>\r\nReceived: for <contact@example.com>\r\n', 'Relay'],
  ['one hop', relay, outer, 'Mailbox'],
  ['an inner record that kept its name', relay, trace.replace('X-X-', 'X-'), 'Contact'],
  ['renamed orphan record', relay, outer + 'X-X-Forwarded-For: contact@example.com me@gmail.example\r\n' + inner, 'Mailbox'],
  ['unrelated direct mail', mailbox, inner, 'Mailbox'],
  ['no trace', relay, 'To: contact@example.com\r\nCc: me@gmail.example\r\n', 'Relay'],
  ['wrong outer destination', relay, inner + trace, 'Relay'],
  ['wrong inner destination', relay, outer + outer + inner, 'Mailbox'],
  ['inconsistent pair', relay, outer.replace('me@gmail.example inbox', 'me@gmail.example other') + trace, 'Relay'],
  ['missing pair', relay, 'X-Forwarded-To: inbox@example.com\r\n' + trace, 'Relay'],
  ['multiple sources', relay, outer.replace('me@', 'contact@example.com me@') + trace, 'Relay'],
  ['orphan record', relay, 'X-Forwarded-For: me@gmail.example inbox@example.com\r\n' + trace, 'Relay'],
  ['unknown source', relay, trace.replace('Contact@', 'Other@'), 'Mailbox'],
  ['a forwarder before the original recipient', relay, trace + 'X-Forwarded-To: contact@example.com\r\nX-X-Forwarded-For: friend@example.net contact@example.com\r\n', 'Contact'],
  ['plus address', relay, trace.replace('Contact@', 'contact+news@'), 'Contact'],
])('resolves a delivery with %s', async (_, to, headers, expected) => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = forwarding;
  await receive('mail', to, headers + original);
  await run();
  expect(email().account).toBe(expected);
});

test.each([
  ['user@例え.example', 'School'],
  ['user@-invalid.例え.example', 'Relay'],
  ['user..name@例え.example', 'Relay'],
])('validates a resend address before domain matching (%s)', async (address, expected) => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = {
    ...forwarding,
    accounts: [...forwarding.accounts, { name: 'School', address: 'user@例え.example', recipients: ['*@例え.example', '*@-invalid.例え.example'] }],
  };
  await receive('mail', relay, 'Resent-From: <' + address + '>\r\n' + original);
  await run();
  expect(email().account).toBe(expected);
});

test('a catch-all account does not claim an unknown forwarder', async () => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = {
    ...forwarding, accounts: [...forwarding.accounts, { name: 'Other', address: 'other@example.com', recipients: ['*'] }],
  };
  await receive('mail', relay, trace.replace('Contact@', 'Friend@') + 'Resent-From: other@school.example\r\n' + original);
  await run();
  expect(email().account).toBe('Mailbox');
});

test('without forwarding recipients even an intact trace uses the envelope', async () => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = { accounts: forwarding.accounts, rules: [] };
  await receive('mail', relay, trace + original);
  await run();
  expect(email().account).toBe('Relay');
});

test('a matched account named after the relay does not get an unmatched warning', async () => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = { ...forwarding, accounts: [{ name: relay, address: contact, recipients: [contact] }] };
  await receive('mail', relay, trace + original);
  await run();
  expect(email().account).toBe(relay);
  expect(email().importWarnings).toBeUndefined();
  await receive('unmatched', relay, 'Message-ID: <B@example.org>\r\n\r\nHi');
  await run();
  expect(email(1).importWarnings).toBe('No account matched the recipient.');
});

test('resolves the same account on a headers-only import', async () => {
  vi.mocked(parseMail).mockImplementation(raw => parseReal(raw, { headersOnly: true }));
  settings.INBOX_CONFIG = forwarding;
  await receive('mail', relay.toUpperCase(), trace + original);
  await run();
  expect(email()).toMatchObject({ account: 'Contact', importWarnings: 'Only headers were imported.' });
});

function incoming(to: string, headers = new Headers()) {
  const raw = new Blob([original]);
  return {
    raw: raw.stream(), rawSize: raw.size, headers, canBeForwarded: true, from: 'sender@example.org', to,
    setReject: vi.fn(), forward: vi.fn<ForwardableEmailMessage['forward']>(), reply: vi.fn(),
  };
}

test('only direct delivery sends a copy, including when the return route is misconfigured', async () => {
  const env = { ...settings, INBOX_CONFIG: JSON.stringify(forwarding), FALLBACK_FORWARD_TO: mailbox };
  const direct = incoming(contact);
  await worker.email(direct, env);
  expect(direct.forward).toHaveBeenCalledTimes(1);
  const [to, marker] = direct.forward.mock.calls[0]!;
  expect(to).toBe(mailbox);
  expect(marker?.get('X-Miloa-Inbox-Copy')).toBe('1');
  const returned = incoming(relay.toUpperCase());
  await worker.email(returned, env);
  expect(returned.forward).not.toHaveBeenCalled();
  const marked = incoming(relay, marker);
  await worker.email(marked, { ...env, INBOX_CONFIG: settings.INBOX_CONFIG });
  expect(marked.forward).not.toHaveBeenCalled();
  expect((await status()).counts.queued).toBe(3);
});

test.each(['{', '{}', undefined])('an unreadable configuration (%s) keeps the original without forwarding', async value => {
  settings.INBOX_CONFIG = value;
  const message = incoming(contact);
  await worker.email(message, { ...settings, FALLBACK_FORWARD_TO: mailbox });
  expect(message.forward).not.toHaveBeenCalled();
  const { objects } = await settings.RAW.list();
  expect(await (await settings.RAW.get(objects[0]!.key))?.text()).toBe(original);
  await run();
  expect(await status()).toMatchObject({ gate: { kind: 'pause' }, counts: { queued: 1 } });
  settings.INBOX_CONFIG = forwarding;
  await run(900_000);
  expect(email().account).toBe('Contact');
});

for (const failure of ['none', 'R2', 'register']) {
  test.each([true, false])('receipt failure ' + failure + ', forwarding succeeds %s', async success => {
    const forward = vi.fn(async () => {
      if (!success) throw new Error('private body');
      return { messageId: 'forwarded' };
    });
    const message = {
      raw: new Blob(['original']).stream(), rawSize: 8, headers: new Headers(), canBeForwarded: true,
      from: 'sender@example.com', to: 'alias@example.com', setReject: vi.fn(), forward,
      reply: async () => ({ messageId: 'reply' }),
    };
    if (failure === 'R2') vi.spyOn(settings.RAW, 'put').mockRejectedValue(new Error('private body'));
    if (failure === 'register') {
      vi.spyOn(Inbox.prototype, 'register').mockRejectedValue(new Error('RPC unavailable'));
    }
    const result = worker.email(message, { ...settings, FALLBACK_FORWARD_TO: 'backup@example.com' });
    if (failure === 'none') await result;
    else await expect(result).rejects.toThrow('ingest_failed');
    expect(forward).toHaveBeenCalledWith('backup@example.com', expect.any(Headers));
    expect(logs.some(line => line.includes('forward_failed'))).toBe(!success);
    expect(message.setReject).not.toHaveBeenCalled();
    expect(logs.join(' ')).not.toContain('private body');
    const files = await settings.RAW.list({ prefix: 'raw/' });
    if (failure === 'R2') expect(files.objects).toHaveLength(0);
    else {
      const key = files.objects[0]!.key;
      expect(key).toMatch(/^raw\/2035\/01\/[a-f0-9-]+\.eml$/);
      const saved = await settings.RAW.get(key);
      expect(saved?.customMetadata).toEqual({ mailFrom: message.from, rcptTo: message.to, receivedAt: String(now) });
      expect(await saved?.text()).toBe('original');
      if (failure === 'none') expect((await status()).counts.queued).toBe(1);
    }
  });
}

test('notifies once on the eighth retry and continues retrying after the one-hour cap', async () => {
  const send = vi.fn(async () => { throw new Error('private body'); });
  Object.assign(settings, { ALERT_EMAIL: { send }, ALERT_FROM: 'alert@example.com', ALERT_TO: 'admin@example.com' });
  try {
    fake.intercept = () => { throw new Error('private body'); };
    vi.mocked(parseMail).mockResolvedValue(rich);
    await receive();
    for (let attempt = 1; attempt <= 9; attempt++) {
      await run(attempt === 1 ? 0 : Math.min(3_600_000, 30_000 * 2 ** (attempt - 2)));
      expect((await status()).messages[0]).toMatchObject({
        attempts: attempt, next_at: now + Math.min(3_600_000, 30_000 * 2 ** (attempt - 1)),
      });
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(logs.join(' ')).not.toContain('private body');
    fake.intercept = undefined;
    await run(3_600_000);
    expect((await status()).counts.done).toBe(1);
  } finally {
    delete settings.ALERT_EMAIL;
    delete settings.ALERT_FROM;
    delete settings.ALERT_TO;
  }
});

test('retries registration with the same R2 key after two lost acknowledgements', async () => {
  const register = Inbox.prototype.register;
  async function drop(this: Inbox, receipt: Parameters<Inbox['register']>[0]) {
    await register.call(this, receipt);
    throw new Error('lost acknowledgement');
  }
  vi.spyOn(Inbox.prototype, 'register').mockImplementationOnce(drop).mockImplementationOnce(drop);
  await worker.email({
    raw: new Blob(['original']).stream(), rawSize: 8, headers: new Headers(), canBeForwarded: true,
    from: 'sender@example.com', to: 'one@example.com', setReject: vi.fn(), forward: vi.fn(), reply: vi.fn(),
  }, settings);
  expect((await settings.RAW.list()).objects).toHaveLength(1);
  expect((await status()).counts.queued).toBe(1);
  await run();
  expect((await status()).counts.done).toBe(1);
});

test('registration during an upload leaves the second alarm armed', async () => {
  let registered = false;
  fake.boundary = async (when, call) => {
    if (when === 'before' && call === 'put' && !registered) {
      registered = true;
      await receive('second');
    }
  };
  await deliver(rich, 'first');
  expect((await status()).counts).toMatchObject({ queued: 1, done: 1 });
  vi.mocked(parseMail).mockResolvedValue({ ...mail, messageId: 'second' });
  await run();
  expect((await status()).counts.done).toBe(2);
  expect(await runDurableObjectAlarm(stub())).toBe(false);
});

test('retention runs without new arrivals and remains disabled by default', async () => {
  await deliver(mail, 'one');
  expect(await runDurableObjectAlarm(stub())).toBe(false);
  settings.INBOX_CONFIG = { accounts, rules: [], rawRetentionDays: 1 };
  await deliver(mail, 'two');
  await run(86_399_999);
  expect(await settings.RAW.head('one')).not.toBeNull();
  await run(1);
  expect(await settings.RAW.head('one')).toBeNull();
  expect(await settings.RAW.head('two')).toBeNull();
  expect(await runDurableObjectAlarm(stub())).toBe(false);
});

test('search includes a deleted entry, and a search failure cannot trigger a replacement', async () => {
  fake.loseResponse = true;
  await deliver(mail, 'one');
  fake.entries[0]!.deleted = true;
  failOnce('search', 400, { error: 'search_rejected' });
  await run(60_000);
  expect((await status()).gate?.kind).toBe('pause');
  await run(900_000);
  expect(fake.entries).toHaveLength(1);
  expect((await status()).counts.done).toBe(1);
});

test('rejects alert storms, even when sending the first alert fails', async () => {
  const send = vi.fn(async () => { throw new Error('transport failed'); });
  Object.assign(settings, { ALERT_EMAIL: { send }, ALERT_FROM: 'alert@example.com', ALERT_TO: 'admin@example.com' });
  try {
    for (const key of ['a', 'b', 'c']) {
      if (key === 'c') now += 3_600_000;
      failOnce('create', 400, { error: 'bad_request' });
      await deliver({ ...mail, messageId: key }, key);
      expect(send).toHaveBeenCalledTimes(key === 'c' ? 2 : 1);
    }
    expect((await status()).counts.failed).toBe(3);
  } finally {
    delete settings.ALERT_EMAIL;
    delete settings.ALERT_FROM;
    delete settings.ALERT_TO;
  }
});

test('reuses uploads by content if parsing changes their order on retry', async () => {
  const a = part('one');
  const b = part('two');
  failOnce('create', 500);
  await deliver({ ...mail, attachments: [a, b] }, 'one');
  vi.mocked(parseMail).mockResolvedValue({ ...mail, attachments: [b, a] });
  await run(60_000);
  expect(email().attachments).toEqual([id(101), id(100)]);
  expect(fake.files.size).toBe(3);
});

test('consecutive overloads without Retry-After back off across different messages', async () => {
  failOnce('create', 429);
  await deliver(mail, 'one');
  expect((await status()).gate?.until).toBe(now + 30_000);
  await receive('two');
  vi.mocked(parseMail).mockResolvedValue({ ...mail, messageId: 'two' });
  failOnce('create', 503);
  await run(30_000);
  expect((await status()).gate?.until).toBe(now + 60_000);
  await run(59_999);
  expect(fake.entries).toHaveLength(0);
  vi.mocked(parseMail).mockResolvedValue(mail);
  await run(1);
  expect(email().messageId).toBe(mail.messageId);
  expect((await status()).gate).toBeNull();
});

function largeMessage() {
  return [
    'Subject: Big', 'Content-Type: multipart/mixed; boundary=outer', '',
    '--outer', 'Content-Type: multipart/related; boundary="inner"', '',
    '--inner', 'Content-Type: text/html; charset=utf-8', '', '<p>Hello</p><img src="cid:photo">',
    '--inner', 'Content-Type: image/png', 'Content-ID: <photo>', 'Content-Transfer-Encoding: base64', '', 'AP+A',
    '--inner--', '--outer', 'Content-Type: application/octet-stream; name=big.bin',
    'Content-Transfer-Encoding: base64', '', 'YWJj'.repeat(2 * 1024 * 1024) + 'AP8=',
    '--outer', 'Content-Type: text/plain', 'Content-Disposition: attachment; filename=note.txt',
    'Content-Transfer-Encoding: quoted-printable', '', 'abc=00=FF=  ', '=41', 'next',
    '--outer', 'Content-Type: message/rfc822', '', 'Subject: nested', '', 'body', '--outer--', '',
  ].join('\r\n');
}

test('imports a large message and sends each decoded file intact', async () => {
  fake.maxSize = 25 * 1024 * 1024;
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = forwarding;
  await receive('large', relay, trace + largeMessage());
  await run();
  const result = email();
  expect(result.account).toBe('Contact');
  expect(fake.entries[0]?.body).toBe('');
  expect(fake.files.get(email().textBody!)?.data).toBe('Hello');
  expect(result.snippet).toBe('Hello');
  expect(result.importWarnings).toBeUndefined();
  expect(result.rawEml).toBeUndefined();
  expect(fake.files.get(result.htmlBody!)?.data).toBe('<p>Hello</p><img src="cid:photo">');
  expect(result.inlineAssets?.[0]?.contentId).toBe('photo');
  expect(fake.files.get(result.inlineAssets![0]!.file)?.bytes).toEqual(new Uint8Array([0, 255, 128]));
  const files = result.attachments!.map(file => fake.files.get(file)!);
  expect(files.map(file => file.filename)).toEqual(['big.bin', 'note.txt', 'message.eml']);
  const expected = new TextEncoder().encode('abc'.repeat(2 * 1024 * 1024) + '\0\0');
  expected[expected.length - 1] = 255;
  expect(await crypto.subtle.digest('SHA-256', files[0]!.bytes!)).toEqual(await crypto.subtle.digest('SHA-256', expected));
  expect(files[1]?.bytes).toEqual(new Uint8Array([97, 98, 99, 0, 255, 65, 13, 10, 110, 101, 120, 116]));
  expect(files[2]?.data).toBe('Subject: nested\r\n\r\nbody');
});

test('a large file over max_size leaves the body and other attachments readable', async () => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  await receive('large', undefined, largeMessage());
  await run();
  expect(fake.entries[0]?.body).toBe('');
  expect(fake.files.get(email().textBody!)?.data).toBe('Hello');
  expect(email().attachments?.map(file => fake.files.get(file)?.filename)).toEqual(['note.txt', 'message.eml']);
  expect(email().importWarnings).toContain('Files were omitted');
  expect(email().importWarnings).toContain('The original was omitted');
});

const reimport = (query: string, token = 'admin') => worker.fetch(new Request('https://admin.test/reimport' + query, {
  method: 'POST', headers: { Authorization: 'Bearer ' + token },
}), { ...settings, ADMIN_TOKEN: 'admin' });

test('updates a headers-only import by entry ID, preserving notes, edits and the original', async () => {
  fake.maxSize = 25 * 1024 * 1024;
  vi.mocked(parseMail).mockImplementationOnce(raw => parseReal(raw, { headersOnly: true })).mockImplementation(parseReal);
  await receive('large', undefined, largeMessage());
  await run();
  const previous = email();
  const entry = fake.entries[0]!;
  expect(entry.body).toBe('');
  expect(previous.importWarnings).toContain('Only headers');
  entry.tag_ids.push(id(81));
  entry.archived = true;
  entry.title = 'Edited';
  entry.field_values = { ...entry.field_values,
    [ids.fields.subject]: { type: 'text', value: 'Edited subject' },
    [ids.fields.read]: { type: 'boolean', value: true }, [ids.fields.starred]: { type: 'boolean', value: true } };
  const query = '?entry_id=' + entry.id;
  expect((await reimport(query, 'invalid')).status).toBe(401);
  expect((await reimport('')).status).toBe(400);
  expect((await reimport('?entry_id=x')).status).toBe(400);
  expect(await (await reimport(query)).json()).toEqual({ queued: 1 });
  expect(await (await reimport(query)).json()).toEqual({ queued: 0 });
  entry.body = 'My notes';
  await run();
  expect(fake.calls).not.toContain('body');
  expect(fake.files.get(email().textBody!)?.data).toBe('Hello');
  expect(fake.entries).toHaveLength(1);
  expect(entry).toMatchObject({ archived: true, title: 'Edited', tag_ids: [ids.tagId, id(81)], body: 'My notes' });
  expect(email()).toMatchObject({ subject: 'Edited subject', read: true, starred: true, rawEml: previous.rawEml,
    messageId: previous.messageId, threadId: previous.threadId, snippet: 'Hello' });
  expect(email().importWarnings).toBeUndefined();
  expect(email().attachments).toHaveLength(3);
  expect(fake.calls.filter(call => call === 'put')).toHaveLength(7);
  expect(await stub().reimport(entry.id)).toBe(1);
  await run();
  expect(fake.calls.filter(call => call === 'put')).toHaveLength(7);
  expect(fake.entries).toHaveLength(1);
});

test.each(['read', 'fields'])('deletion before %s during reimport never creates a replacement', async stage => {
  await deliver(mail, 'original');
  const entry = fake.entries[0]!;
  expect(await stub().reimport(entry.id)).toBe(1);
  fake.calls.length = 0;
  fake.intercept = call => {
    if (call === stage) entry.deleted = true;
    return undefined;
  };
  await run();
  expect(entry.deleted).toBe(true);
  expect(fake.calls).not.toContain('create');
  expect(await status()).toMatchObject({ gate: null, counts: { done: 1 } });
});

test('only retained originals can be reimported and failed updates resume without creating entries', async () => {
  settings.INBOX_CONFIG = { accounts, rules: [], rawRetentionDays: 1 };
  await deliver(mail, 'original');
  const entry = fake.entries[0]!;
  failOnce('fields', 400);
  expect(await stub().reimport(entry.id)).toBe(1);
  await run();
  expect((await status()).counts.failed).toBe(1);
  await receive('duplicate');
  await run(86_400_000);
  expect(await settings.RAW.head('original')).not.toBeNull();
  expect(await stub().retry()).toBe(1);
  await run();
  expect(fake.entries).toHaveLength(1);
  expect(fake.calls.filter(call => call === 'fields')).toHaveLength(2);
  expect(await stub().reimport(entry.id)).toBe(0);
  expect(await settings.RAW.head('original')).toBeNull();
});

test('a waiting delivery gets a turn between batches without resending earlier files', async () => {
  const many = { ...mail, attachments: Array.from({ length: 40 }, (_, n) => part('file' + n)) };
  vi.mocked(parseMail).mockResolvedValue(many).mockResolvedValueOnce(many).mockResolvedValueOnce({ ...mail, messageId: 'next' });
  await receive('many');
  await receive('next');
  await run();
  expect(fake.entries).toHaveLength(0);
  await run();
  expect(email().messageId).toBe('next');
  await run(1);
  expect(email(1).attachments).toHaveLength(40);
  expect(fake.calls.filter(call => call === 'put')).toHaveLength(42);
});

test.each(['throw', 'invalid', 'repeated stop'])('a failed reparse (%s) leaves the original entry intact', async mode => {
  await deliver(rich, 'original', undefined, 'Subject: bad\r\nContent-Type: multipart/mixed\r\n\r\nbroken');
  const original = structuredClone(fake.entries[0]!);
  expect(await stub().reimport(original.id)).toBe(1);
  fake.calls.length = 0;
  if (mode === 'throw') vi.mocked(parseMail).mockRejectedValueOnce(new Error('parse failed'));
  else if (mode === 'invalid') vi.mocked(parseMail).mockImplementation(parseReal);
  else await runInDurableObject(stub(), (_, state) => { state.storage.sql.exec('UPDATE mail SET starts = 3'); });
  await run();
  expect(fake.entries).toEqual([original]);
  expect(fake.calls).not.toContain('body');
  expect(await status()).toMatchObject({ gate: null, counts: { failed: 1 } });
});

test.each([['read', 403], ['fields', 403], ['fields', 409]] as const)(
  'a permanent reimport refusal during %s (%i) does not pause delivery', async (stage, code) => {
    await deliver(mail, 'original');
    expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
    failOnce(stage, code, { error: code === 409 ? 'entry_merged' : 'forbidden' });
    await run();
    expect(await status()).toMatchObject({ gate: null, counts: { failed: 1 } });
    await deliver({ ...mail, messageId: 'next' }, 'next');
    expect(email(1).messageId).toBe('next');
  });

test('reimport replaces a missing text file without resending the other parts', async () => {
  await deliver(rich, 'original');
  const previous = email();
  fake.files.delete(previous.textBody!);
  fake.calls.length = 0;
  expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
  await run();
  expect(email().textBody).not.toBe(previous.textBody);
  expect(fake.files.get(email().textBody!)?.data).toBe(mail.body);
  expect(fake.calls.filter(call => call === 'put')).toHaveLength(1);
  expect(email().htmlBody).toBe(previous.htmlBody);
});

test('reimport refreshes parsing warnings and retains rule failures', async () => {
  const warnings = ['Tags omitted (forbidden): ' + id(80), 'Archive failed: forbidden'];
  await deliver({ ...mail, warnings: [...warnings, 'Only headers were imported.'] }, 'original');
  expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
  vi.mocked(parseMail).mockResolvedValue({ ...mail, warnings: ['Invalid Date header.'] });
  await run();
  expect(email().importWarnings?.split('\n').sort()).toEqual([...warnings, 'Invalid Date header.'].sort());
});

test('repairs multiple lost PUTs in one alarm after connectivity returns', async () => {
  vi.mocked(parseMail).mockResolvedValue({ ...mail, attachments: Array.from({ length: 8 }, (_, i) => part('f' + i)) });
  await receive();
  fake.intercept = call => { if (call === 'put') throw new Error('connection lost'); return undefined; };
  await run();
  for (let i = 0; i < 6; i++) await run(3_600_000);
  fake.intercept = undefined;
  await run(3_600_000);
  expect((await status()).counts.done).toBe(1);
  expect(email().attachments?.map(file => fake.files.get(file)?.data)).toEqual(Array.from({ length: 8 }, (_, i) => 'f' + i));
  expect([...fake.files.values()].filter(file => file.data !== undefined)).toHaveLength(9);
});

test('repeated stops on a large attachment preserve the text before falling back to headers', async () => {
  await receive('large', undefined, largeMessage());
  await runInDurableObject(stub(), (_, state) => { state.storage.sql.exec('UPDATE mail SET starts = 3'); });
  fake.maxSize = 25 * 1024 * 1024;
  vi.mocked(parseMail).mockImplementation(parseReal);
  await run();
  expect(fake.entries[0]?.body).toBe('');
  expect(fake.files.get(email().textBody!)?.data).toBe('Hello');
  expect(email().attachments).toEqual([]);
  expect(email().htmlBody).toBeUndefined();
  expect(email().importWarnings).toContain('repeated interruptions');
  expect(fake.files.get(email().rawEml!)?.data === largeMessage()).toBe(true);
});

test('two messages with many files do not keep yielding to each other', async () => {
  const many = { ...mail, attachments: Array.from({ length: 70 }, (_, n) => part('file' + n)) };
  vi.mocked(parseMail).mockResolvedValue(many).mockResolvedValueOnce(many).mockResolvedValueOnce({ ...many, messageId: 'next' });
  await receive('many');
  await receive('next');
  await run();
  await run(1);
  await run(1);
  expect((await status()).counts.done).toBe(2);
  expect(fake.calls.filter(call => call === 'put')).toHaveLength(142);
});

test('a merged entry is rejected before sending files or writing to the merge target', async () => {
  await deliver(mail, 'original');
  expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
  vi.mocked(parseMail).mockResolvedValue(rich);
  fake.intercept = call => call === 'read' ? Response.json({ ...fake.entries[0], id: id(9000) }) : undefined;
  fake.calls.length = 0;
  await run();
  expect(fake.calls).toEqual(['schema', 'read']);
  expect((await status()).counts.failed).toBe(1);
});

test('reimport repairs lost attachment PUTs without writing the body', async () => {
  await deliver(mail, 'original');
  expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
  vi.mocked(parseMail).mockResolvedValue(rich);
  fake.intercept = call => { if (call === 'put') throw new Error('connection lost'); return undefined; };
  await run();
  await run(30_000);
  fake.intercept = undefined;
  await run(60_000);
  expect(fake.calls).not.toContain('body');
  expect((await status()).counts.done).toBe(1);
  expect(fake.files.get(email().htmlBody!)?.data).toBe('<b>hi</b>');
  expect(fake.files.get(email().attachments![0]!)?.data).toBe('report');
  expect(fake.files.get(email().inlineAssets![0]!.file)?.data).toBe('picture');
});

test('removing the Email tag between read and PATCH fails only that reimport', async () => {
  await deliver(mail, 'original');
  expect(await stub().reimport(fake.entries[0]!.id)).toBe(1);
  fake.intercept = call => {
    if (call !== 'fields') return;
    fake.entries[0]!.tag_ids = [];
    return Response.json({
      error: 'entry_rejected', problem: { code: 'invalid_value', fault: 'unknown_field', path: [ids.fields.snippet] },
    }, { status: 400 });
  };
  await run();
  expect(await status()).toMatchObject({ gate: null, counts: { failed: 1 } });
  await deliver({ ...mail, messageId: 'next' }, 'next');
  expect(email(1).messageId).toBe('next');
});

const metadata: ImportMetadata = {
  key: 'a'.repeat(64), mailbox: 'one@example.com', receivedAt: Date.UTC(2020, 0, 1),
  direction: 'Inbound', state: 'rules',
};
const otherKey = 'b'.repeat(64);
const importedPath = `import/${metadata.key}.eml`;

function post(path: string, body: BodyInit, headers: Record<string, string> = {}) {
  return worker.fetch(new Request('https://admin.test' + path, {
    method: 'POST', body, headers: { Authorization: 'Bearer test-admin', ...headers },
  }), { ...settings, ADMIN_TOKEN: 'test-admin' });
}

function submit(changes: Partial<ImportMetadata> = {}, raw = original, headers: Record<string, string> = {}) {
  const prefix = new TextEncoder().encode(JSON.stringify({ ...metadata, ...changes }));
  const body = new Blob([prefix, raw]);
  return post('/import', body, {
    'Content-Length': String(body.size), [IMPORT_METADATA_LENGTH]: String(prefix.length), ...headers,
  });
}

async function enqueue(changes?: Partial<ImportMetadata>, raw?: string) {
  const response = await submit(changes, raw);
  expect(response.status).toBe(200);
  expect(parseImportResult(await response.json())).toEqual({ accepted: true });
}

async function checkKeys(keys: string[]) {
  const body = JSON.stringify({ keys });
  return post('/import/check', body, { 'Content-Length': String(body.length) });
}

test('checks the ledger before upload and recovers on either side of registration and after expiry', async () => {
  settings.INBOX_CONFIG = { accounts, rules: [], rawRetentionDays: 1 };
  const existing = async () => parseImportCheckResult(await (await checkKeys([metadata.key, otherKey])).json()).existing;
  expect(await existing()).toEqual([]);
  const register = Inbox.prototype.register;
  vi.spyOn(Inbox.prototype, 'register')
    .mockRejectedValueOnce(new Error('before registration'))
    .mockImplementationOnce(async function (this: Inbox, receipt) {
      await register.call(this, receipt);
      throw new Error('lost acknowledgement');
    });
  expect((await submit()).status).toBe(503);
  expect(await (await settings.RAW.get(importedPath))?.text()).toBe(original);
  expect(await existing()).toEqual([]);
  expect((await submit()).status).toBe(503);
  expect(await existing()).toEqual([metadata.key]);
  await enqueue({}, 'replacement');
  expect(await (await settings.RAW.get(importedPath))?.text()).toBe(original);
  fake.loseResponse = true;
  await run();
  await run(60_000);
  await enqueue();
  expect((await status()).counts.done).toBe(1);
  await run(86_400_000);
  expect(await settings.RAW.head(importedPath)).toBeNull();
  await enqueue();
  expect(await settings.RAW.head(importedPath)).toBeNull();
  expect(await existing()).toEqual([metadata.key]);
  expect(fake.entries).toHaveLength(1);
  expect(logs.join(' ')).not.toContain('private');
});

test('rejects invalid imports before storage without echoing mail or credentials', async () => {
  const invalid = [
    [await submit({}, original, { Authorization: '' }), 401],
    [await post('/import/check', '{}', { Authorization: '' }), 401],
    [await checkKeys(['A'.repeat(64)]), 400],
    [await checkKeys(Array(101).fill(metadata.key)), 400],
    [await post('/import', original), 411],
    [await submit({}, original, { [IMPORT_METADATA_LENGTH]: '0' }), 400],
    [await submit({}, original, { 'Content-Length': String(MAX_IMPORT_BYTES + 4097) }), 413],
    [await submit({}, ''), 400],
    [await submit({ mailbox: 'bad' }), 400],
    [await submit({ key: 'a'.repeat(63) }), 400],
    [await submit({ receivedAt: 1.5 }), 400],
    [await submit({ direction: 'Outbound', state: { read: false, archived: true, starred: true } }), 400],
    [await post('/import', mail.subject + mail.body, { 'Content-Length': '24', [IMPORT_METADATA_LENGTH]: '10' }), 400],
  ] as const;
  for (const [response, code] of invalid) {
    expect(response.status).toBe(code);
    expect(await response.text()).toBe('');
  }
  expect((await settings.RAW.list()).objects).toEqual([]);
  expect((await status()).counts.queued).toBe(0);
  expect(logs).toEqual([]);
});

test('concurrent submissions share one receipt and progress stays separate by mailbox', async () => {
  await Promise.all([enqueue(), enqueue()]);
  await enqueue({ key: otherKey, mailbox: 'Two@example.com' });
  const keys = Array.from({ length: 99 }, (_, n) => n.toString(16).padStart(64, '0'));
  expect(await (await checkKeys([...keys, otherKey])).json()).toEqual({ existing: [otherKey] });
  await run();
  const response = await worker.fetch(new Request('https://admin.test/status', {
    headers: { Authorization: 'Bearer test-admin' },
  }), { ...settings, ADMIN_TOKEN: 'test-admin' });
  expect(parseImportProgress(await response.json()).imports).toEqual([
    { mailbox: metadata.mailbox, queued: 0, done: 1, duplicate: 0, failed: 0 },
    { mailbox: 'two@example.com', queued: 1, done: 0, duplicate: 0, failed: 0 },
  ]);
});

test('a later delivery goes first with 50,000 imports queued', async () => {
  await runInDurableObject(stub(), (_, { storage }) => {
    storage.sql.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<50000)
      INSERT INTO mail (raw_key, rcpt_to, mail_from, received_at, state, next_at, import_direction, import_only)
      SELECT 'old-' || i, 'one@example.com', '', i, 'queued', i, 'Inbound', 1 FROM seq`);
  });
  await receive();
  await run();
  expect(email().receivedAt).toBe(new Date(now).toISOString());
  expect(parseImportProgress(await status()).imports).toEqual([
    { mailbox: metadata.mailbox, queued: 50_000, done: 0, duplicate: 0, failed: 0 },
  ]);
});

test('a large import yields to a live delivery, resumes uploads and never yields to another import', async () => {
  const many = { ...mail, attachments: Array.from({ length: 70 }, (_, n) => part('file' + n)) };
  vi.mocked(parseMail).mockResolvedValueOnce(many).mockResolvedValueOnce({ ...mail, messageId: 'live' })
    .mockResolvedValueOnce({ ...many, messageId: 'second' }).mockResolvedValueOnce(many);
  await enqueue();
  await enqueue({ key: otherKey });
  fake.boundary = async (when, call) => {
    if (when === 'after' && call === 'put') {
      fake.boundary = undefined;
      await receive();
    }
  };
  await run();
  expect(fake.entries).toHaveLength(0);
  await run();
  expect(email().messageId).toBe('live');
  await run(1);
  await run();
  expect(email(1).attachments).toHaveLength(70);
  expect(email(2).attachments).toHaveLength(70);
  expect(fake.calls.filter(call => call === 'put')).toHaveLength(143);
  expect((await status()).counts.done).toBe(3);
});

test.each([429, 503])('after import HTTP %i, only new mail resumes at Retry-After', async code => {
  const alarm = () => runInDurableObject(stub(), (_, { storage }) => storage.getAlarm());
  await enqueue();
  failOnce('schema', code, {}, { 'Retry-After': '10' });
  await run();
  expect(await alarm()).toBe(now + 40_000);
  await enqueue({ key: otherKey });
  expect(await alarm()).toBe(now + 40_000);
  await receive();
  expect(await alarm()).toBe(now + 10_000);
  await run(9_999);
  expect(fake.entries).toHaveLength(0);
  await run(1);
  expect(email().receivedAt).toBe(new Date(now - 10_000).toISOString());
  expect(await alarm()).toBe(now + 30_000);
  await run(29_999);
  expect((await status()).imports[0]?.queued).toBe(2);
  await run(1);
  expect((await status()).imports[0]?.queued).toBe(1);
});

test('successive overloads without Retry-After extend the wait across imports', async () => {
  await enqueue();
  await enqueue({ key: otherKey });
  fake.intercept = () => new Response(null, { status: 503 });
  const alarm = () => runInDurableObject(stub(), (_, { storage }) => storage.getAlarm());
  await run();
  expect((await status()).gate?.until).toBe(now + 30_000);
  expect(await alarm()).toBe(now + 60_000);
  await run(60_000);
  expect((await status()).gate?.until).toBe(now + 60_000);
  expect(await alarm()).toBe(now + 120_000);
});

test.each([false, true])('an import leaves the live entry unchanged (forwarded: %s)', async forwarded => {
  vi.mocked(parseMail).mockImplementation(parseReal);
  settings.INBOX_CONFIG = forwarding;
  await receive('live', forwarded ? relay : contact, forwarded ? trace + original : original);
  await run();
  const before = structuredClone(fake.entries);
  settings.INBOX_CONFIG = { accounts: forwarding.accounts, rules: [] };
  await enqueue({
    mailbox: forwarded ? mailbox : contact, state: { read: true, starred: false, archived: true },
  }, (forwarded ? inner : '') + original);
  await run();
  expect((await status()).imports[0]?.duplicate).toBe(1);
  expect(fake.entries).toEqual(before);
});

test('an imported parent joins its earlier reply and preserves the original receipt time', async () => {
  await deliver({ ...mail, messageId: 'reply', inReplyTo: 'message' }, 'reply');
  vi.mocked(parseMail).mockResolvedValue(mail);
  await enqueue();
  await run();
  expect(email(1)).toMatchObject({
    direction: 'Inbound', threadId: email().threadId, receivedAt: new Date(metadata.receivedAt).toISOString(),
  });
});

const archived = { read: true, starred: false, archived: true };
const unread = { read: false, starred: false, archived: false };
test.each([
  ['Inbound', 'rules', { read: true, starred: true, archived: true }],
  ['Inbound', unread, unread],
  ['Inbound', archived, archived],
  ['Outbound', 'rules', archived],
  ['Outbound', archived, archived],
  ['Outbound', { ...archived, starred: true }, { ...archived, starred: true }],
] as const)('imports %s state %j while retaining rule tags', async (direction, state, expected) => {
  settings.INBOX_CONFIG = {
    ...forwarding, forwardingRecipients: [mailbox],
    rules: [{ all: archive.all, actions: [
      { type: 'read' }, { type: 'star' }, { type: 'archive' }, { type: 'addTag', tagId: id(50) },
    ] }],
  };
  vi.mocked(parseMail).mockImplementation(parseReal);
  await enqueue({ mailbox, direction, state }, inner + original);
  await run();
  expect(email()).toMatchObject({
    direction, read: expected.read, starred: expected.starred, account: direction === 'Inbound' ? 'Contact' : 'Mailbox',
  });
  expect(!!fake.entries[0]!.archived).toBe(expected.archived);
  expect(fake.entries[0]!.tag_ids).toContain(id(50));
});

test('import failures can be retried without using the alert slot for live mail', async () => {
  const send = vi.fn();
  Object.assign(settings, { ALERT_EMAIL: { send }, ALERT_FROM: 'alert@example.com', ALERT_TO: 'admin@example.com' });
  try {
    await enqueue();
    failOnce('create', 413, { message: [mail.subject, mail.body, settings.MILOA_TOKEN].join(' ') });
    await run();
    expect(send).not.toHaveBeenCalled();
    expect((await status()).imports[0]?.failed).toBe(1);
    const report = JSON.stringify(await status()) + logs.join(' ');
    for (const value of [mail.subject, mail.body, settings.MILOA_TOKEN, 'test-admin']) expect(report).not.toContain(value);
    expect(logs.join(' ')).not.toContain(metadata.mailbox);
    failOnce('create', 413);
    await deliver({ ...mail, messageId: 'live' }, 'live');
    expect(send).toHaveBeenCalledOnce();
    expect(await stub().retry(1)).toBe(1);
    await run();
    expect((await status()).imports[0]).toMatchObject({ done: 1, failed: 0 });
  } finally {
    delete settings.ALERT_EMAIL;
    delete settings.ALERT_FROM;
    delete settings.ALERT_TO;
  }
});

test('a global pause on an import still sends an alert', async () => {
  const send = vi.fn();
  Object.assign(settings, { ALERT_EMAIL: { send }, ALERT_FROM: 'alert@example.com', ALERT_TO: 'admin@example.com' });
  try {
    await enqueue();
    failOnce('schema', 401);
    await run();
    expect((await status()).gate?.kind).toBe('pause');
    expect(send).toHaveBeenCalledOnce();
  } finally {
    delete settings.ALERT_EMAIL;
    delete settings.ALERT_FROM;
    delete settings.ALERT_TO;
  }
});

test('opening a pre-import ledger twice preserves the queued delivery and its priority', async () => {
  await receive();
  await runInDurableObject(stub(), (_, { storage }) => {
    storage.sql.exec(`DROP INDEX queue; DROP INDEX import_progress;
      ALTER TABLE mail DROP COLUMN import_only;
      ALTER TABLE mail DROP COLUMN import_direction;
      ALTER TABLE mail DROP COLUMN import_state`);
    new Ledger(storage);
    new Ledger(storage);
  });
  await enqueue({ receivedAt: now });
  await run();
  expect((await status()).imports[0]?.queued).toBe(1);
  expect(email().receivedAt).toBe(new Date(now).toISOString());
  vi.mocked(parseMail).mockResolvedValue({ ...mail, messageId: 'historical' });
  await run();
  expect(email(1).receivedAt).toBe(new Date(now + 1).toISOString());
});

test('an overload on live mail reserves its retry before the next import', async () => {
  await receive();
  await enqueue();
  failOnce('schema', 429, {}, { 'Retry-After': '1' });
  await run();
  await run(1_000);
  expect(fake.calls).toEqual(['schema']);
  await run(29_000);
  expect(email().receivedAt).toBe(new Date(now - 30_000).toISOString());
  expect((await status()).imports[0]?.queued).toBe(1);
});

test('an import yields to a due live retry that already has a thread', async () => {
  failOnce('link', 500);
  await deliver(mail, 'live');
  const many = { ...mail, messageId: 'import', attachments: Array.from({ length: 70 }, (_, n) => part('file' + n)) };
  vi.mocked(parseMail).mockResolvedValueOnce(many);
  await enqueue();
  fake.boundary = async (when, call) => {
    if (when === 'after' && call === 'put') {
      fake.boundary = undefined;
      now += 30_000;
    }
  };
  await run();
  expect(fake.entries).toHaveLength(0);
  await run();
  expect(email().messageId).toBe('message');
  vi.mocked(parseMail).mockResolvedValueOnce(many);
  await run(1);
  expect(email(1).attachments).toHaveLength(70);
});

test('a live copy of a failed import alerts for the original ledger id without duplicating it', async () => {
  const send = vi.fn();
  Object.assign(settings, { ALERT_EMAIL: { send }, ALERT_FROM: 'alert@example.com', ALERT_TO: 'admin@example.com' });
  try {
    await enqueue();
    failOnce('create', 413);
    await run();
    expect(send).not.toHaveBeenCalled();
    await deliver(mail, 'live');
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: expect.stringContaining('POST /retry?id=1'),
    }));
    expect((await status()).counts).toMatchObject({ failed: 1, duplicate: 1 });
    expect(await stub().retry(1)).toBe(1);
    await run();
    expect(fake.entries).toHaveLength(1);
    expect((await status()).imports[0]?.done).toBe(1);
  } finally {
    delete settings.ALERT_EMAIL;
    delete settings.ALERT_FROM;
    delete settings.ALERT_TO;
  }
});

test('a live copy promotes the pending import without losing its saved create attempt', async () => {
  fake.loseResponse = true;
  await enqueue();
  await run();
  expect(fake.entries).toHaveLength(1);
  failOnce('search', 429, {}, { 'Retry-After': '120' });
  await run(60_000);
  await receive();
  await run(120_000);
  expect((await status()).counts.duplicate).toBe(1);
  await run();
  expect((await status()).imports[0]?.done).toBe(1);
  expect(fake.entries).toHaveLength(1);
  expect(fake.calls.filter(call => call === 'create')).toHaveLength(1);
});

test('retry leaves the import deadline visible without extending or skipping it', async () => {
  await enqueue();
  failOnce('schema', 429, {}, { 'Retry-After': '86400' });
  await run();
  await stub().retry();
  await run();
  expect(await status()).toMatchObject({ gate: null, importUntil: now + 86_430_000 });
  expect(fake.entries).toHaveLength(0);
  await run(86_430_000);
  expect(await status()).toMatchObject({ importUntil: null, counts: { done: 1 } });
});

test('retention during an import wait preserves the overload count across messages', async () => {
  settings.INBOX_CONFIG = { accounts, rules: [], rawRetentionDays: 1 };
  await receive();
  await run();
  now += 86_400_000 - 40_000;
  await enqueue();
  await enqueue({ key: otherKey });
  fake.intercept = () => new Response(null, { status: 503 });
  await run();
  await run(40_000);
  expect(await settings.RAW.head('original')).toBeNull();
  await run(20_000);
  expect((await status()).gate).toMatchObject({ kind: 'wait', count: 2, until: now + 60_000 });
});

test('a live copy starts a fresh retry and alert cycle after eight silent import failures', async () => {
  const send = vi.fn();
  Object.assign(settings, { ALERT_EMAIL: { send }, ALERT_FROM: 'alert@example.com', ALERT_TO: 'admin@example.com' });
  try {
    fake.intercept = call => call === 'link' ? new Response(null, { status: 500 }) : undefined;
    await enqueue();
    const delays = [0, 30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000];
    for (const delay of delays) await run(delay);
    expect(send).not.toHaveBeenCalled();
    expect((await status()).messages[0]).toMatchObject({ attempts: 8, next_at: now + 3_600_000 });

    await deliver(mail, 'live');
    await run();
    expect((await status()).messages[0]).toMatchObject({ id: 1, attempts: 1, next_at: now + 30_000 });
    for (const delay of delays.slice(1, 7)) await run(delay);
    expect(send).not.toHaveBeenCalled();
    await run(1_920_000);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      subject: 'miloa email import retrying: message 1',
    }));
    fake.intercept = undefined;
    await run(3_600_000);
    expect(fake.entries).toHaveLength(1);
    expect((await status()).counts).toMatchObject({ done: 1, duplicate: 1 });
  } finally {
    delete settings.ALERT_EMAIL;
    delete settings.ALERT_FROM;
    delete settings.ALERT_TO;
  }
});
