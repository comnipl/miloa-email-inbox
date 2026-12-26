import { expect, test } from 'vitest';
import { parseMail } from './parseMail';

test.each([
  ['ISO-2022-JP', 'GyRCRnxLXDhsGyhC', '日本語'],
  ['Shift_JIS', 'k/qWe4zqh0Du4O2V', '日本語①髙﨑'],
  ['CP932', 'k/qWe4zqh0Du4O2V', '日本語①髙﨑'],
  ['ISO-2022-JP-MS', 'GyRCRnxLXDhsLSF8Ynl1GyhC', '日本語①髙﨑'],
  ['cp50220', 'GyRCRnxLXDhsLSF8Ynl1GyhC', '日本語①髙﨑'],
  ['cp50221', 'GyRCRnxLXDhsLSF8Ynl1GyhC', '日本語①髙﨑'],
])('decodes %s headers and body', async (charset, encoded, text) => {
  const raw = [
    `Subject: =?${charset}?B?${encoded}?=`,
    `Content-Type: text/plain; charset="${charset}"`,
    'Content-Transfer-Encoding: base64',
    '', encoded,
  ].join('\r\n');
  const mail = await parseMail(new TextEncoder().encode(raw).buffer);
  expect(mail.subject).toBe(text);
  expect(mail.body).toBe(text);
});
