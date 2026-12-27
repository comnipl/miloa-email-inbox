import { expect, test } from 'vitest';
import { completeEmailFields, decodeEmail, encodeEmail, resolveEmailTag, type Email, type EmailIds } from './index';

let n = 0;
const fields = completeEmailFields([], () => 'id-' + ++n);
const tag = { id: 'tag', kind: 'tag', fields } as const;
const ids = resolveEmailTag(tag);
const minimal = { receivedAt: '2026-12-25T15:00:00.000Z', read: false, starred: false };
const file = '01k9t4m6n8p0q2r4s6v8w0x2yc';
const mail: Email = {
  ...minimal, direction: 'Inbound', subject: 'Meeting 📅', fromAddress: 'me@example.com', fromName: 'Me',
  to: ['you@example.org'], cc: [], account: 'Work', starred: true, sentAt: minimal.receivedAt,
  snippet: 'hello', messageId: 'A@example.com', importWarnings: 'partial',
  inReplyTo: 'a@example.com', references: ['root@example.com', 'a@example.com'],
  threadId: 'root@example.com', textBody: file, htmlBody: file, attachments: [file],
  inlineAssets: [{ contentId: 'logo', file }], rawEml: file,
};

test('maps the whole Email schema to miloa field and variant IDs', () => {
  const values = encodeEmail(mail, ids);
  expect(Object.keys(values)).toHaveLength(22);
  expect(values[ids.fields.textBody]).toEqual({ type: 'file', value: file });
  expect(values[ids.fields.subject]).toEqual({ type: 'text', value: 'Meeting 📅' });
  expect(values[ids.fields.direction]).toEqual({
    type: 'enum', value: { variant_id: ids.direction.Inbound, field_values: {} },
  });
  expect(values[ids.fields.inlineAssets]).toEqual({ type: 'array', value: [
    { type: 'object', value: { field_values: {
      [ids.inlineAssets.contentId]: { type: 'text', value: 'logo' },
      [ids.inlineAssets.file]: { type: 'file', value: file },
    } } },
  ] });
  expect(values[ids.fields.attachments]).toEqual({ type: 'array', value: [{ type: 'file', value: file }] });
  expect(decodeEmail({ ...values, unrelated: { type: 'text', value: 'Ignore' } }, ids)).toEqual(mail);
});

test('round-trips sparse entries with explicit false flags using only saved IDs', () => {
  const saved: EmailIds = JSON.parse(JSON.stringify(ids));
  const values = encodeEmail(minimal, saved);
  expect(values).toEqual({
    [ids.fields.receivedAt]: { type: 'date_time', value: minimal.receivedAt },
    [ids.fields.read]: { type: 'boolean', value: false },
    [ids.fields.starred]: { type: 'boolean', value: false },
  });
  expect(decodeEmail(values, saved)).toEqual(minimal);
  const outbound = { ...minimal, direction: 'Outbound' } as const;
  expect(decodeEmail(encodeEmail(outbound, saved), saved)).toEqual(outbound);
});

test('rejects type mismatches, incomplete entries, invalid timestamps and unknown variants', () => {
  const values = encodeEmail(minimal, ids);
  expect(() => decodeEmail({}, ids)).toThrow();
  expect(() => decodeEmail({ ...values, [ids.fields.read]: { type: 'text', value: 'false' } }, ids)).toThrow();
  expect(() => decodeEmail({ ...values, [ids.fields.direction]: {
    type: 'enum', value: { variant_id: 'missing', field_values: {} },
  } }, ids)).toThrow();
  expect(() => encodeEmail({ ...minimal, receivedAt: '2026-02-30T00:00:00.000Z' }, ids)).toThrow();
});

test('limits snippets to 1 KiB without splitting Unicode', () => {
  const values = encodeEmail({ ...minimal, snippet: '日'.repeat(400) }, ids);
  expect(decodeEmail(values, ids).snippet).toBe('日'.repeat(341));
});

test('replaces NUL in scalar, array and nested text before writing', () => {
  const values = encodeEmail({
    ...minimal, fromName: 'A\0B', to: ['a\0b'], inlineAssets: [{ contentId: 'c\0d', file }],
  }, ids);
  expect(JSON.stringify(values)).not.toContain('\\u0000');
  expect(decodeEmail(values, ids)).toMatchObject({
    fromName: 'A�B', to: ['a�b'], inlineAssets: [{ contentId: 'c�d', file }],
  });
});

test('a missing flag cannot silently change an email status', () => {
  const values = encodeEmail(minimal, ids);
  for (const flag of ['read', 'starred'] as const) {
    const partial = { ...values };
    delete partial[ids.fields[flag]];
    expect(() => decodeEmail(partial, ids)).toThrow();
  }
});
