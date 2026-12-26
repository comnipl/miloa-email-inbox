import assert from 'node:assert/strict';
import { cpus, release, totalmem } from 'node:os';
import type { EntryCounts, Tag } from '@comnipl/miloa-plugin-contract';
import { emailTag, resolveEmailTag } from '@inbox/schema';
import { loadList, type List } from '../list';
import { criteria, type Query, type Source } from '../search';
import { localApi } from './local';

const workspace = process.argv[2];
assert(workspace && /^[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(workspace), 'Pass the workspace id from seed.ts');
const request = await localApi(workspace);
const tags = await request<Tag[]>('/workspaces/:ws/tags', undefined, 'GET');
const tag = tags.find(tag => tag.name === emailTag.name);
assert(tag);
let requests = 0;
const source: Source = {
  ids: resolveEmailTag(tag), baseFilter: null,
  search: params => {
    requests++;
    return request('/workspaces/:ws/entries/search', params);
  },
};
const count = async (query: Query) =>
  (await request<EntryCounts>('/workspaces/:ws/entries/counts', criteria(source, query))).total;

assert.equal(await count({ folder: 'all' }), 50_000);
assert.equal(await count({}), 40_000);
console.log({ cpu: cpus()[0]?.model, ram: totalmem(), kernel: release(), node: process.version });

async function sample(query: Query) {
  requests = 0;
  const start = performance.now();
  const badge = query.text ? null : count({ unread: true });
  let list: List | undefined;
  let firstMs = 0;
  do {
    list = await loadList(source, query, list);
    if (!firstMs) firstMs = performance.now() - start;
    for (const batch of list.batches) {
      assert.deepEqual(batch.problems, []);
      for (const row of batch.rows) assert.equal(row.members.length, 4);
    }
  } while (list.cursor !== null && list.seen.size < 25);
  const rows = list.seen.size;
  const unread = await badge;
  const ms = performance.now() - start;
  if (badge) assert.equal(unread, 13_333);
  return { rows, requests, firstMs: Math.round(firstMs), ms: Math.round(ms) };
}

const period = { since: '2025-01-10T00:00:00.000Z', before: '2025-02-01T00:00:00.000Z' };
const cases: Query[] = [
  { attachments: true }, { unread: true, starred: true }, period,
  { ...period, folder: 'all', account: 'work', attachments: true, unread: true, starred: true,
    text: 'no-such-mail', in: new Set(['recipient', 'subject']) },
  {}, { text: 'weekly' }, { text: 'saffron' }, { text: 'no-such-mail' },
  { text: 'saffron', in: new Set(['subject', 'sender', 'snippet', 'recipient']) }, { text: 'no-such-mail', in: new Set(['subject', 'sender', 'snippet', 'recipient']) },
  { text: 'weekly', in: new Set(['subject']) }, { text: 'no-such-mail', in: new Set(['subject']) },
  { text: 'saffron', in: new Set(['snippet']) },
];
async function measure(query: Query) {
  const warm = await sample(query);
  if (query.text === 'saffron') assert.equal(warm.rows, 5);
  else if (query.text === 'no-such-mail') assert.equal(warm.rows, 0);
  else assert(warm.rows >= 25);
  const ms = [];
  for (let i = 0; i < 5; i++) {
    const run = await sample(query);
    assert.equal(run.rows, warm.rows);
    ms.push(run.ms);
  }
  console.log({ query, warm, ms, median: [...ms].sort((a, b) => a - b)[2] });
}

for (const query of cases) await measure(query);

source.baseFilter = {
  kind: 'field', field_id: source.ids.fields.fromAddress, operator: 'eq',
  value: { type: 'text', value: 'sender1@example.test' },
};
const account = 'work';
console.log({ account, visible: await count({ account }) });
await measure({ account, text: 'no-such-mail', in: new Set(['snippet']) });
