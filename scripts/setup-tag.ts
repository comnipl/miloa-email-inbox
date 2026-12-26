import { readFile } from 'node:fs/promises';
import { parseEmailIds } from '@inbox/schema';
import { setupTag } from './setup';

const { MILOA_WORKSPACE_ID, MILOA_SETUP_TOKEN, MILOA_API_URL, MILOA_TAG_ID } = process.env;
if (!MILOA_WORKSPACE_ID || !MILOA_SETUP_TOKEN) {
  throw new Error('Set MILOA_WORKSPACE_ID and MILOA_SETUP_TOKEN');
}
const savedPath = process.argv[2];
const ids = await setupTag({
  workspaceId: MILOA_WORKSPACE_ID,
  token: MILOA_SETUP_TOKEN,
  baseUrl: MILOA_API_URL,
  tagId: MILOA_TAG_ID || undefined,
  savedIds: savedPath ? parseEmailIds(JSON.parse(await readFile(savedPath, 'utf8'))) : undefined,
});
console.log(JSON.stringify(ids, null, 2));
