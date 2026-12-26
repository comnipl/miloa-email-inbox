import { completeEmailFields, emailTag, encodeEmail, resolveEmailTag, type Tag } from '@inbox/schema';
import { localApi, newId } from './local';

const workspace = newId();
const request = await localApi(workspace);
await request('/__test/workspaces/:ws/fixture/setup', { kinds: 1 });
const tag = await request<Tag>('/workspaces/:ws/tags', {
  name: emailTag.name, fields: completeEmailFields([], newId),
});
const ids = resolveEmailTag(tag);

function synthetic(i: number) {
  const account = i % 2 ? 'work' : 'home';
  const thread = Math.floor(i / 8);
  const marker = i % 10_000 === 1 ? 'saffron ' : '';
  const body = (marker + '来週の打ち合わせに関する連絡です。'.repeat(80)).slice(0, 1024);
  const field_values = encodeEmail({
    direction: 'Inbound', account, threadId: `thread-${thread}@example.test`,
    messageId: `mail-${i}@example.test`, receivedAt: new Date(Date.UTC(2025, 0, 1) + i * 60_000).toISOString(),
    fromAddress: `sender${i % 137}@example.test`, fromName: `担当者 ${i % 137}`,
    to: [`${account}@example.test`], cc: i % 3 ? [] : ['team@example.test'],
    read: i % 3 !== 0, starred: i % 17 === 0, snippet: body,
  }, ids);
  const title = `${i % 5 === 1 ? 'weekly' : 'message'} ${thread}`;
  return { title, body, tag_ids: [tag.id], field_values };
}

async function create(i: number) {
  const entry = await request<{ id: string }>('/workspaces/:ws/entries', synthetic(i));
  if (i % 5 === 0) await request('/workspaces/:ws/entries/' + entry.id, { archived: true }, 'PATCH');
}

console.log({ workspace });
for (let i = 0; i < 50_000; i += 5) {
  await Promise.all(Array.from({ length: 5 }, (_, j) => create(i + j)));
  if ((i + 5) % 1000 === 0) console.log(i + 5);
}
console.log(`Ready: ${workspace}`);
