import { expect, test } from 'vitest';
import { neutralizeDirectives, normalizeMessageId, prepareEmailBody, truncateUtf8 } from './text';

test('Message-ID keeps case and removes only surrounding whitespace and brackets', () => {
  expect(normalizeMessageId('  <MiXeD@Example.COM>\r\n')).toBe('MiXeD@Example.COM');
  expect(normalizeMessageId('a@b')).toBe('a@b');
  for (const id of ['', '<>', '<a', 'a>', '<a> <b>']) expect(normalizeMessageId(id)).toBeUndefined();
});

test('UTF-8 truncation stops at the last complete code point', () => {
  const input = 'A日😀B';
  for (const [limit, expected] of ['', 'A', 'A', 'A', 'A日', 'A日', 'A日', 'A日', 'A日😀', input].entries()) {
    expect(truncateUtf8(input, limit)).toBe(expected);
  }
  expect(truncateUtf8(input, 100)).toBe(input);
  expect(() => truncateUtf8(input, -1)).toThrow(RangeError);
});

test.each(['image', 'pdf', 'audio', 'video', 'file', 'entry'])('neutralizes every %s opener even in code', kind => {
  const directive = '::' + kind + '[x]{#01k9t4m6n8p0q2r4s6v8w0x2yc}';
  const input = ['prefix ' + directive, '```', directive, '```', ':' + directive].join('\n');
  const safe = neutralizeDirectives(input);
  expect(safe).not.toContain('::' + kind + '[');
  expect(safe.replaceAll('\u200b', '')).toBe(input);
  expect(neutralizeDirectives(safe)).toBe(safe);
  expect(neutralizeDirectives('::other[ ::file ::')).toBe('::other[ ::file ::');
});

test.each([':entry', '::entry', ':::entry'])('prevents labelled and unlabelled %s references', opener => {
  const ref = '{#01k9t4m6n8p0q2r4s6v8w0x2yc}';
  const input = opener + ref + ' ' + opener + '[label]' + ref;
  const safe = neutralizeDirectives(input);
  expect(safe).not.toContain(':entry');
  expect(safe.replaceAll('\u200b', '')).toBe(input);
});

test('accounts for inserted characters before limiting the body to 64 KiB', () => {
  const body = prepareEmailBody('\0::file[' + 'x'.repeat(65536));
  expect(body).not.toContain('\0');
  expect(body).not.toContain('::file[');
  expect(new TextEncoder().encode(body)).toHaveLength(65536);
});
