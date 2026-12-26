import { expect, test } from 'vitest';
import { parseMail } from './parseMail';

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).buffer;

function multipart(kind: string, boundary: string, ...parts: string[]) {
  return [
    `Content-Type: multipart/${kind}; boundary="${boundary}"`,
    '', ...parts.map(part => `--${boundary}\r\n${part}`), `--${boundary}--`,
  ].join('\r\n');
}

function file(id: string, type = 'image/png', disposition = 'inline') {
  return [
    `Content-Type: ${type}`, `Content-ID: <${id}>`, `Content-Disposition: ${disposition}; filename="${id}"`,
    'Content-Transfer-Encoding: base64', '', 'AP+A',
  ].join('\r\n');
}

const html = '<p>HTML &amp; text</p><img src="CID:Logo%40test"><img src="cid:document">cid:unused';
const related = multipart('related', 'pictures', 'Content-Type: text/html\r\n\r\n' + html,
  file('Logo@test', 'image/png', 'attachment'), file('unused'), file('document', 'application/pdf'));

test('uses the plain alternative and retains HTML, named addresses, dates and case-sensitive IDs', async () => {
  const mail = await parseMail(bytes([
    'Subject: =?UTF-8?B?5pel5pys?=', ' =?UTF-8?B?6Kqe?=',
    'From: Sender <Sender@example.test>',
    'To: Group: a@example.test, b@example.test;, C <c@example.test>',
    'Cc: D <d@example.test>',
    'Date: Wed, 01 Jan 2025 12:34:56 +0900',
    'Message-ID: <A@Example.test>',
    'In-Reply-To: <B@Example.test>',
    'References: <First@example.test>', ' <B@Example.test>',
    multipart('alternative', 'body', 'Content-Type: text/plain\r\n\r\nPlain', related),
  ].join('\r\n')));
  expect(mail).toMatchObject({
    subject: '日本語', fromName: 'Sender', fromAddress: 'Sender@example.test',
    to: ['a@example.test', 'b@example.test', 'c@example.test'], cc: ['d@example.test'],
    sentAt: '2025-01-01T03:34:56.000Z', messageId: 'A@Example.test',
    inReplyTo: 'B@Example.test', references: ['First@example.test', 'B@Example.test'],
    body: 'Plain', snippet: 'Plain', html, needsRawEml: false, warnings: [],
  });
  expect(mail.inlineAssets).toEqual([{
    filename: 'Logo@test', contentType: 'image/png', contentId: 'Logo@test', bytes: new Uint8Array([0, 255, 128]),
  }]);
  expect(mail.attachments.map(part => part.filename)).toEqual(['unused', 'document']);
});

test('keeps a nested email as an EML attachment with its own headers and body', async () => {
  const inner = 'Subject: inner\r\n\r\nNested body';
  const mail = await parseMail(bytes('Subject: outer\r\n' + multipart('mixed', 'parts',
    'Content-Type: text/plain\r\n\r\nOuter body', 'Content-Type: message/rfc822\r\n\r\n' + inner)));
  expect(mail.subject).toBe('outer');
  expect(mail.body).toBe('Outer body');
  expect(mail.attachments).toEqual([{
    contentType: 'message/rfc822', filename: 'message.eml', bytes: encoder.encode(inner),
  }]);
});

test('extracts readable text from HTML when plain is effectively empty', async () => {
  const content = '<head><title>Skip</title><style>img{background:url(cid:style)}</style></head>' +
    '<p>A &amp; <b>B</b><br>C</p><script>hidden</script><blockquote>quoted</blockquote>' +
    '<img srcset="cid:first 1x, cid:second 2x"><!-- <img src="cid:comment"> --><img src="cid:%zz">';
  const mail = await parseMail(bytes(multipart('mixed', 'outer',
    multipart('alternative', 'alt', 'Content-Type: text/plain\r\n\r\n \t\u200b',
      'Content-Type: text/html\r\n\r\n' + content),
    file('comment'), file('first'), file('second'), file('style'))));
  expect(mail.html).toBe(content);
  expect(mail.body).toBe('A & B\nC\n\\> quoted');
  expect(mail.snippet).toBe('A & B C');
  expect(mail.inlineAssets.map(part => part.contentId)).toEqual(['first', 'second', 'style']);
  expect(mail.attachments.map(part => part.filename)).toEqual(['comment']);
});

test('decodes RFC 2231 continuations and retains extensions within 255 code points', async () => {
  const mail = await parseMail(bytes(multipart('mixed', 'parts',
    "Content-Disposition: attachment; filename*0*=UTF-8''%E6%97%A5;\r\n filename*1*=%E6%9C%AC.txt\r\n\r\na",
    file('😀'.repeat(260) + '.bin'))));
  expect(mail.attachments.map(part => part.filename)).toEqual(['日本.txt', '😀'.repeat(251) + '.bin']);
});

test('generates a stable ID and omits an invalid sentAt', async () => {
  const input = 'Date: unknown\r\nFrom: sender@example.test\r\nSubject:   \r\n\r\nText';
  const mail = await parseMail(bytes(input));
  expect(mail.subject).toBe('(No Subject)');
  expect(mail.sentAt).toBeUndefined();
  expect(mail.warnings).toEqual(['Invalid Date header.']);
  expect(mail.needsRawEml).toBe(false);
  expect(mail.messageId).toMatch(/^[a-f0-9]{64}@generated\.invalid$/);
  expect((await parseMail(bytes(input))).messageId).toBe(mail.messageId);
  expect((await parseMail(bytes(input + '!'))).messageId).not.toBe(mail.messageId);
});

test.each(['\r\n', '\n'])('ignores delivery headers in generated IDs with %j line endings', async eol => {
  const headers = [
    'Date: Wed, 01 Jan 2025 12:34:56 +0900', 'From: sender@example.test', 'Subject: Retry',
  ].join(eol);
  const input = headers + eol + eol + 'first\n\nlast';
  const mail = await parseMail(bytes(input));
  const retry = await parseMail(bytes('Received: by relay.example.test' + eol + input));
  expect(retry.messageId).toBe(mail.messageId);
  expect((await parseMail(bytes(input.replace('first', 'changed')))).messageId).not.toBe(mail.messageId);
  expect((await parseMail(bytes(input.replace('Retry', 'Other')))).messageId).not.toBe(mail.messageId);
  const partial = await parseMail(bytes('Content-Type: multipart/mixed; boundary=missing' + eol + input));
  expect(partial.needsRawEml).toBe(true);
  expect(partial.messageId).toBe(mail.messageId);
});

test('hashes an empty body for headers without a separator', async () => {
  const headers = 'From: sender@example.test\r\nSubject: Empty';
  const empty = await parseMail(bytes(headers + '\r\n\r\n'));
  expect((await parseMail(bytes(headers))).messageId).toBe(empty.messageId);
  expect((await parseMail(bytes(headers + '\r\n'))).messageId).toBe(empty.messageId);
});

test('keeps the generated ID when a delivery header pushes the message over 8 MiB', async () => {
  const received = encoder.encode('Received: by relay.example.test\r\n');
  const raw = new Uint8Array(8 * 1024 * 1024 + received.length).fill(65);
  raw.set(received);
  encoder.encodeInto('Subject: Large retry\r\nFrom: sender@example.test\r\n\r\n', raw.subarray(received.length));
  const first = await parseMail(raw.buffer.slice(received.length));
  const retry = await parseMail(raw.buffer);
  expect(first.needsRawEml).toBe(false);
  expect(retry.needsRawEml).toBe(true);
  expect(retry.messageId).toBe(first.messageId);
});

test('keeps quotes and signatures in escaped Markdown, excludes both from the snippet', async () => {
  const input = [
    'Subject: example', '', '# *Title*', '> old', 'Reply', '-- ', 'signature',
    '::file[name]{#id}', ':entry{#id}', '[link](url)', '$math$',
  ].join('\r\n');
  const mail = await parseMail(bytes(input));
  expect(mail.body).toBe([
    '\\# \\*Title\\*', '\\> old', 'Reply', '\\-\\- ', 'signature',
    '::\u200bfile\\[name\\]\\{\\#id\\}', ':\u200bentry\\{\\#id\\}', '\\[link\\]\\(url\\)', '\\$math\\$',
  ].join('\n'));
  expect(mail.snippet).toBe('# *Title* Reply');
});

test('limits UTF-8 after escaping and only marks omitted content', async () => {
  const header = 'Subject: test\n\n';
  const exact = (await parseMail(bytes(header + '*'.repeat(32768)))).body;
  expect(exact).toBe('\\*'.repeat(32768));
  const mail = await parseMail(bytes(header + '日'.repeat(30000)));
  expect(mail.snippet).toBe('日'.repeat(341));
  expect(encoder.encode(mail.body).length).toBeLessThanOrEqual(65536);
  expect(mail.body).toMatch(/^日{21837,21845}\n\n… \(Message truncated\)$/);
});

test('retains HTML and attachments before referenced images, counting the original in the limit', async () => {
  const files = Array.from({ length: 260 }, (_, i) => file(String(i)));
  const mail = await parseMail(bytes(multipart('mixed', 'outer', related, ...files)));
  expect(mail.html).toBe(html);
  expect(mail.attachments).toHaveLength(254);
  expect(mail.attachments.at(-1)?.filename).toBe('251');
  expect(mail.inlineAssets).toEqual([]);
  expect(mail.needsRawEml).toBe(true);
  expect(mail.warnings).toEqual(['File limit of 256 reached. Omitted 9.']);
});

test('allows 256 files when no original was requested', async () => {
  const raw = bytes(multipart('mixed', 'outer', ...Array.from({ length: 256 }, (_, i) => file(String(i)))));
  const mail = await parseMail(raw);
  expect(mail.attachments).toHaveLength(256);
  expect(mail.needsRawEml).toBe(false);
  const withRaw = await parseMail(raw, { includeRawEml: true });
  expect(withRaw.attachments).toHaveLength(255);
  expect(withRaw.needsRawEml).toBe(true);
});

test('keeps the beginning of a 25 MiB message without changing the original', async () => {
  const raw = new Uint8Array(25 * 1024 * 1024).fill(65);
  encoder.encodeInto('Subject: Large\r\nFrom: sender@example.test\r\nMessage-ID: <Big>\r\n\r\nSubject: body\r\n', raw);
  const mail = await parseMail(raw.buffer);
  expect(mail).toMatchObject({
    subject: 'Large', fromAddress: 'sender@example.test', messageId: 'Big',
    needsRawEml: true, attachments: [], inlineAssets: [],
  });
  expect(mail.html).toBeUndefined();
  expect(mail.warnings).toHaveLength(1);
  expect(mail.body).toMatch(/^Subject: body[\s\S]+… \(Message truncated\)$/);
  expect(mail.snippet).toMatch(/^Subject: body A/);
  expect(raw.at(-1)).toBe(65);
});

test.each([
  'Content-Type: multipart/mixed\r\n\r\nbroken',
  'Content-Type: multipart/mixed; boundary=missing\r\n\r\nno parts',
  multipart('mixed', 'parts', 'X-Large: ' + 'a'.repeat(2 * 1024 * 1024) + '\r\n\r\ntext'),
])('recovers headers when MIME content cannot be read %#', async content => {
  const mail = await parseMail(bytes('Subject: recovered\nMessage-ID: <Id>\n' + content));
  expect(mail).toMatchObject({
    subject: 'recovered', messageId: 'Id', body: '', snippet: '', needsRawEml: true, attachments: [], inlineAssets: [],
  });
  expect(mail.warnings).toHaveLength(1);
});

test('keeps HTML intact and finds references beyond the text limit', async () => {
  const content = '<p>' + 'a'.repeat(70000) + '</p><img src="cid:last">';
  const mail = await parseMail(bytes(multipart('related', 'r',
    'Content-Type: text/html\r\n\r\n' + content, file('last'))));
  expect(mail.html).toBe(content);
  expect(mail.inlineAssets[0]?.contentId).toBe('last');
  expect(mail.body.endsWith('… (Message truncated)')).toBe(true);
  expect(encoder.encode(mail.body).length).toBe(65536);
  expect(mail.snippet).toBe('a'.repeat(1024));
});

test('retains a recoverable original even when there are no usable headers', async () => {
  const mail = await parseMail(bytes('broken'));
  expect(mail).toMatchObject({ subject: '(No Subject)', body: '', needsRawEml: true });
  expect(mail.messageId).toMatch(/@generated\.invalid$/);
  expect(mail.warnings).toHaveLength(1);
});

test.each(['boundary=""', 'boundary="é"', 'boundary=missing'])('preserves the original for an unusable %s', async parameter => {
  const mail = await parseMail(bytes(`Content-Type: (comment) multipart/mixed; ${parameter}\r\n\r\n--x\r\nraw`));
  expect(mail).toMatchObject({ body: '', needsRawEml: true });
  expect(mail.warnings).toHaveLength(1);
});

test.each(['(comment) boundary="ab"', 'boundary*0="a"; boundary*1="b"'])('accepts %s parsed by postal-mime', async parameter => {
  const raw = multipart('mixed', 'ab', 'Content-Type: text/plain\r\n\r\ntext', file('picture'));
  const mail = await parseMail(bytes(raw.replace('boundary="ab"', parameter)));
  expect(mail).toMatchObject({ body: 'text', needsRawEml: false, warnings: [] });
  expect(mail.attachments[0]?.filename).toBe('picture');
});

test('accepts an empty multipart alternative', async () => {
  const mail = await parseMail(bytes(multipart('alternative', 'a',
    'Content-Type: text/plain\r\n\r\n', 'Content-Type: text/html\r\n\r\n')));
  expect(mail).toMatchObject({ body: '', warnings: [], needsRawEml: false });
});

test('omits the sender address when only a display name is present', async () => {
  const mail = await parseMail(bytes('From: Display Only\n\nBody'));
  expect(mail.fromName).toBe('Display Only');
  expect(mail.fromAddress).toBeUndefined();
});

test('recovers late headers and the final unterminated line when MIME parsing fails', async () => {
  const input = 'Received: ' + 'x'.repeat(65536) +
    '\r\nContent-Type: multipart/mixed\r\nSubject: Late\r\nMessage-ID: <late@example.test>';
  const mail = await parseMail(bytes(input));
  expect(mail).toMatchObject({ subject: 'Late', messageId: 'late@example.test', needsRawEml: true });
});

test('includes inline and bottom-posted replies in snippets', async () => {
  const mail = await parseMail(bytes('Subject: Reply\n\nOn Monday Sender wrote:\n> Question\nYes\n> Another\nNo\n-- \nSig'));
  expect(mail.snippet).toBe('Yes No');
});

test('cleans NUL in IDs before storage and thread matching', async () => {
  const mail = await parseMail(bytes([
    'Message-ID: =?UTF-8?Q?<a=00b@example.test>?=', 'In-Reply-To: <p\0q>', 'References: <r\0s>',
    multipart('related', 'p', 'Content-Type: text/html\r\n\r\n<img src="cid:i%00j">', file('i\0j')),
  ].join('\r\n')));
  expect(mail.messageId).toBe('a�b@example.test');
  expect(mail.inReplyTo).toBe('p�q');
  expect(mail.references).toEqual(['r�s']);
  expect(mail.inlineAssets[0]?.contentId).toBe('i�j');
});

test('truncation never splits a Markdown escape', async () => {
  const mail = await parseMail(bytes('Subject: truncate\n\n' + '*'.repeat(32769)));
  expect(mail.body).toBe('\\*'.repeat(32755) + '\n\n… (Message truncated)');
});

test('reads body and inline images when HTML omits head and body delimiters', async () => {
  const mail = await parseMail(bytes(multipart('related', 'r',
    'Content-Type: text/html\r\n\r\n<head><title>Title</title><p>Text</p><img src="cid:logo">', file('logo'))));
  expect(mail.body).toBe('Text');
  expect(mail.inlineAssets[0]?.contentId).toBe('logo');
});

test('marks HTML omitted after a paragraph that exactly fills the body', async () => {
  const full = 'a'.repeat(65536);
  const html = 'Content-Type: text/html\r\n\r\n<p>' + full + '</p>';
  expect((await parseMail(bytes(html))).body).toBe(full);
  const mail = await parseMail(bytes(html + '<p>tail</p>'));
  expect(mail.body.endsWith('\n\n… (Message truncated)')).toBe(true);
  expect(encoder.encode(mail.body)).toHaveLength(65536);
});

test.each(['\r\n', '\n'])('excludes %j line endings from the header budget', async eol => {
  const padding = ('Received: '.padEnd(2097, 'x') + eol).repeat(1000);
  const headers = ['Content-Type: multipart/mixed', 'Message-ID: <at-limit>', '', 'broken'];
  const mail = await parseMail(bytes(padding + headers.join(eol)));
  expect(mail.needsRawEml).toBe(true);
  expect(mail.messageId).toBe('at-limit');
});

test('extracts readable text from oversized HTML, keeps later attachments and reserves the original', async () => {
  const input = multipart('mixed', 'outer',
    'Content-Type: text/html; charset=utf-8\r\n\r\n<p>Visible</p>' + 'x'.repeat(8 * 1024 * 1024),
    'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary\r\n\r\nA\0\r',
    'Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\nYQ==\r\nYg==');
  const mail = await parseMail(bytes(input));
  expect(mail.body).toMatch(/^Visible\nx+[\s\S]+… \(Message truncated\)$/);
  expect(mail.html).toBeUndefined();
  expect(mail.needsRawEml).toBe(true);
  expect(mail.warnings.join()).toContain('text/html');
  expect(mail.attachments[0]?.bytes).toEqual(new Uint8Array([65, 0, 13]));
  expect(mail.attachments[1]?.bytes).toEqual(new Uint8Array([97, 98]));
});
