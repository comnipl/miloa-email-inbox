import { completeEmailFields, emailTag, newEmailTag, resolveEmailTag, type EmailIds, type Tag } from '@inbox/schema';
import { ulid } from 'ulid';

interface SetupOptions {
  workspaceId: string;
  token: string;
  baseUrl?: string;
  tagId?: string;
  savedIds?: EmailIds;
}

export async function setupTag({
  workspaceId, token, baseUrl = 'https://api.miloa.io', savedIds, tagId = savedIds?.tagId,
}: SetupOptions): Promise<EmailIds> {
  const url = new URL(`/workspaces/${encodeURIComponent(workspaceId)}/tags`, baseUrl);
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(url.href + path, {
      method,
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        'Miloa-Version': '2026-11-18',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} tags failed (HTTP ${response.status})`);
    return response.json();
  }

  if (savedIds && savedIds.tagId !== tagId) throw new Error('MILOA_TAG_ID conflicts with saved IDs');
  const tags = await request<Tag[]>('GET', '');
  const matches = tags.filter(tag => tagId ? tag.id === tagId : tag.name === emailTag.name);
  if (matches.length > 1) throw new Error('Multiple Email tags found. Specify MILOA_TAG_ID.');
  const current = matches[0];
  if (!current && tagId) throw new Error('MILOA_TAG_ID not found');
  if (current && savedIds) return resolveEmailTag(current, savedIds);
  const newId = () => ulid().toLowerCase();
  if (!current) return resolveEmailTag(await request<Tag>('POST', '', newEmailTag(newId)));
  const fields = completeEmailFields(current.fields, newId);
  const ids = resolveEmailTag({ ...current, fields });
  if (fields === current.fields) return ids;
  const saved = await request<Tag>('PATCH', '/' + current.id, {
    expected_revision: current.revision, fields,
  });
  return resolveEmailTag(saved);
}
