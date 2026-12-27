import { expect, test } from 'vitest';
import { restoreText } from './legacy';

test.each(['image', 'pdf', 'audio', 'video', 'file', 'entry'])('restores %s references and keeps unrelated zero-width spaces', name => {
  expect(restoreText('::\u200b' + name + '\\[x\\]\\{\\#id\\} :\u200bother')).toBe('::' + name + '[x]{#id} :\u200bother');
});

test('restores only escaped punctuation, including literal backslashes', () => {
  expect(restoreText(':\u200bentry\\{\\#id\\} \\\\ \\*title\\* \\$a\\$')).toBe(':entry{#id} \\ *title* $a$');
});

test('recognizes the unescaped truncation marker only near the old byte limit', () => {
  const marker = '\n\n… (Message truncated)';
  const length = 65536 - Buffer.byteLength(marker);
  for (const gap of [0, 1, 2, 3]) {
    const part = 'a'.repeat(length - gap - 2);
    expect(restoreText(part + '\\*' + marker)).toBe(part + '*' + marker);
  }
  const partial = '::\u200bfi';
  const start = 'a'.repeat(length - Buffer.byteLength(partial));
  expect(restoreText(start + partial + marker)).toBe(start + '::fi' + marker);
  expect(restoreText('notes' + marker)).toBeUndefined();
  expect(restoreText('a'.repeat(65537))).toBeUndefined();
  expect(restoreText('a'.repeat(65536))).toHaveLength(65536);
});

test.each(['# note', '::file[x]{#id}', 'extra\\', '\\x', 'bad\0text', ' note', 'note\n'])(
  'leaves non-Worker text alone (%#)', body => expect(restoreText(body)).toBeUndefined(),
);
