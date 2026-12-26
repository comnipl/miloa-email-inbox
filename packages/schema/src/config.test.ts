import { expect, test } from 'vitest';
import example from '../../worker/config.example.json';
import { parseWorkerConfig, resolveAccount } from './config';

const accounts = [
  { name: 'fallback', address: 'catch@example.com', recipients: ['*'] },
  { name: 'domain', address: 'info@example.com', recipients: ['*@example.com'] },
  { name: 'base', address: 'me@example.org', recipients: ['Me@Example.com'] },
  { name: 'plus', address: 'help@example.com', recipients: ['me+help@example.com'] },
];

test('resolves RCPT TO independently of order and canonical address', () => {
  const config = parseWorkerConfig({ accounts, rules: [] });
  const match = (rcptTo: string) => resolveAccount(config.accounts, rcptTo)?.name;
  expect(match('ME+help@example.COM')).toBe('plus');
  expect(match('me+news+daily@example.com')).toBe('base');
  expect(match('other@example.com')).toBe('domain');
  expect(match('me@example.org')).toBe('fallback');
  expect(match('invalid')).toBeUndefined();
  expect(resolveAccount(parseWorkerConfig(example).accounts, 'other@example.com')).toBeUndefined();
});

test('forwarding recipients are optional literal addresses independent of account patterns', () => {
  const base = { accounts, rules: [] };
  expect(parseWorkerConfig(base).forwardingRecipients).toBeUndefined();
  expect(parseWorkerConfig({ ...base, forwardingRecipients: [' Inbox@Example.org '] }).forwardingRecipients)
    .toEqual(['inbox@example.org']);
  for (const forwardingRecipients of ['inbox@example.org', ['*'], ['*@example.org'], ['no domain'], null]) {
    expect(() => parseWorkerConfig({ ...base, forwardingRecipients })).toThrow();
  }
});

test('accepts all four predicates and actions', () => {
  const rules = [{
    all: [
      { field: 'account', op: 'equals', value: 'base' },
      { field: 'subject', op: 'contains', value: 'news' },
      { field: 'fromAddress', op: 'domain', value: 'example.com' },
      { field: 'cc', op: 'exists' },
    ],
    actions: [
      { type: 'addTag', tagId: '01k9t4m6n8p0q2r4s6v8w0x2yc' },
      { type: 'archive' }, { type: 'read' }, { type: 'star' },
    ],
  }];
  expect(parseWorkerConfig({ accounts, rules }).rules).toEqual(rules);
});

test('rejects ambiguous accounts and unsupported rules before ingestion', () => {
  const all = [{ field: 'cc', op: 'exists' }];
  const actions = [{ type: 'archive' }];
  for (const rule of [
    { all: [], actions }, { all, actions: [] }, { all, actions: [{ type: 'delete' }] },
    { all, actions: [{ type: 'addTag' }] }, { all, actions, regex: true },
    ...[
      { field: 'subject', op: 'regex', value: '.*' },
      { field: 'subject', op: 'exists', value: 'unexpected' },
      { field: 'subject', op: 'contains', value: '' },
      { field: 'subject', op: 'domain', value: 'example.com' },
      { field: 'unknown', op: 'exists' },
    ].map(condition => ({ all: [condition], actions })),
  ]) expect(() => parseWorkerConfig({ accounts, rules: [rule] })).toThrow();

  for (const recipient of ['me@example.com', 'prefix*@example.com', 'bad']) {
    const extra = { name: 'extra', address: 'other@example.org', recipients: [recipient] };
    expect(() => parseWorkerConfig({ accounts: [...accounts, extra], rules: [] })).toThrow();
  }
});

test('raw retention is opt-in and original files default to fallback', () => {
  const base = { accounts, rules: [] };
  expect(parseWorkerConfig(base)).toMatchObject({ rawEml: 'fallback' });
  expect(parseWorkerConfig(base).rawRetentionDays).toBeUndefined();
  expect(parseWorkerConfig({ ...base, rawRetentionDays: 1, rawEml: 'always' }))
    .toMatchObject({ rawRetentionDays: 1, rawEml: 'always' });
  for (const invalid of [{ rawEml: 'never' }, ...[0, -1, 1.5, '2'].map(rawRetentionDays => ({ rawRetentionDays }))]) {
    expect(() => parseWorkerConfig({ ...base, ...invalid })).toThrow();
  }
});
