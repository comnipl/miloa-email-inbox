import { readFile } from 'node:fs/promises';
import { parseEmailIds, type EmailIds } from '@inbox/schema';
import { errorCode, migrate } from './migrate';

async function main() {
  const { MILOA_WORKSPACE_ID, MILOA_SETUP_TOKEN, MILOA_API_URL, MILOA_TAG_ID } = process.env;
  const [path, flag, extra] = process.argv.slice(2);
  if (!MILOA_WORKSPACE_ID || !MILOA_SETUP_TOKEN || !path || (flag !== undefined && flag !== '--apply') || extra !== undefined) {
    console.error('invalid_arguments');
    process.exitCode = 1;
    return;
  }
  let ids: EmailIds;
  try {
    ids = parseEmailIds(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    console.error('invalid_ids');
    process.exitCode = 1;
    return;
  }
  if (MILOA_TAG_ID && MILOA_TAG_ID !== ids.tagId) {
    console.error('tag_mismatch');
    process.exitCode = 1;
    return;
  }
  const counts = await migrate({
    workspaceId: MILOA_WORKSPACE_ID, token: MILOA_SETUP_TOKEN, baseUrl: MILOA_API_URL, ids, apply: flag === '--apply',
  });
  console.log(JSON.stringify(counts));
  if (Object.keys(counts).some(code => !['empty', 'migrated', 'would_clear', 'would_migrate'].includes(code))) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(errorCode(error));
  process.exitCode = 1;
});
