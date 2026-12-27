import { expect, test } from 'vitest';
import { normalizeMessageId, truncateUtf8 } from './text';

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
