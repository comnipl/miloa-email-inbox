import { setTimeout } from 'node:timers/promises';
import { MAX_IMPORT_BYTES } from '@inbox/schema';
import { ConfigurationError, ImportError, retryDelay, type SourceMail } from './import';
import { signIn } from './outlook-auth';

const graph = 'https://graph.microsoft.com';
const root = graph + '/v1.0/me';
const folders = root + '/mailFolders';
const invalid = 'Unexpected Microsoft Graph response. Run the command again.';

async function connect() {
  const token = await signIn();
  return async function get(url: string, optional = false) {
    if (new URL(url).origin !== graph) throw new ConfigurationError(invalid);
    let refreshed = false;
    let access = await token();
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, {
        headers: { Authorization: 'Bearer ' + access, Prefer: 'IdType="ImmutableId"' },
        redirect: 'error', signal: AbortSignal.timeout(120_000),
      }).catch(() => { throw new ImportError('Microsoft Graph request failed. Check the connection and try again.'); });
      if (response.ok || (optional && response.status === 404)) return response;
      await response.body?.cancel();
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        access = await token(true);
        continue;
      }
      const delay = retryDelay(response);
      if ((response.status === 429 || response.status === 503) && attempt < 3) {
        const wait = Number.isNaN(delay) ? 1000 * 2 ** attempt : Math.max(0, delay);
        if (wait > 2_147_483_647) throw new ConfigurationError('Graph requested a long wait. Try again later.');
        await setTimeout(wait);
        access = await token();
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        throw new ConfigurationError('Microsoft Graph denied access. Check consent and sign in again.');
      }
      throw new ImportError(`Microsoft Graph HTTP ${response.status}. Run the command again to resume.`);
    }
  };
}

type Get = Awaited<ReturnType<typeof connect>>;
type Folder = { id: string; childFolderCount: number; '@odata.type'?: string };
type Message = {
  id: string; receivedDateTime: string; isRead: boolean; isDraft: boolean;
  flag: { flagStatus: string }; '@removed'?: unknown;
};

type Cursor = { id: string; outbound: boolean; archived: boolean; url: string };
type Page<T> = { value: T[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string };

async function* pages<T>(get: Get, url: string) {
  for (;;) {
    const page: Page<T> = await (await get(url)).json();
    if (!Array.isArray(page.value)) throw new ImportError(invalid);
    yield page;
    if (!page['@odata.nextLink']) return;
    url = page['@odata.nextLink'];
  }
}

async function mailboxFolders(get: Get) {
  const excluded = new Set<string>();
  async function wellKnown(name: string, optional = false) {
    const response = await get(`${folders}/${name}?$select=id`, optional);
    if (response.status === 404) {
      await response.body?.cancel();
      return;
    }
    const { id } = await response.json();
    if (!id) throw new ImportError(invalid);
    return id as string;
  }
  const inbox = await wellKnown('inbox');
  const sent = await wellKnown('sentitems');
  for (const name of ['junkemail', 'deleteditems', 'drafts', 'outbox', 'conversationhistory', 'searchfolders']) {
    const id = await wellKnown(name, name === 'conversationhistory' || name === 'searchfolders');
    if (id) excluded.add(id);
  }

  const included = new Map<string, Cursor>();
  async function visit(url: string, parentSent: boolean) {
    for await (const page of pages<Folder>(get, url + '?$select=id,childFolderCount')) {
      for (const folder of page.value) {
        const { id, childFolderCount } = folder;
        if (!id || !Number.isInteger(childFolderCount)) throw new ImportError(invalid);
        if (excluded.has(id) || included.has(id) || folder['@odata.type'] === '#microsoft.graph.mailSearchFolder') continue;
        const outbound = parentSent || id === sent;
        const path = folders + '/' + encodeURIComponent(id);
        included.set(id, {
          id, outbound, archived: id !== inbox,
          url: path + '/messages/delta?$select=id,receivedDateTime,isRead,isDraft,flag',
        });
        if (childFolderCount) await visit(path + '/childFolders', outbound);
      }
    }
  }
  await visit(folders, false);
  return included;
}

async function original(get: Get, folder: string, id: string) {
  const url = `${folders}/${encodeURIComponent(folder)}/messages/${encodeURIComponent(id)}`;
  const current = await (await get(url + '?$select=parentFolderId,isDraft')).json();
  if (current.parentFolderId !== folder || current.isDraft !== false) {
    throw new ImportError('Outlook message changed. Run the command again.');
  }
  const response = await get(url + '/$value');
  if (!response.body) throw new ImportError(invalid);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_IMPORT_BYTES) return 'oversized' as const;
    chunks.push(chunk);
  }
  if (!size) throw new ImportError(invalid);
  return Buffer.concat(chunks, size);
}

type OutlookMail = SourceMail & { folder: string };

async function sync(get: Get, cursor: Cursor, messages: Map<string, OutlookMail>) {
  const { id: folder, outbound, archived } = cursor;
  for await (const page of pages<Message>(get, cursor.url)) {
    for (const item of page.value) {
      const { id, isRead, isDraft, flag } = item;
      if (!id) throw new ImportError(invalid);
      if (item['@removed'] || isDraft) {
        if (messages.get(id)?.folder === folder) messages.delete(id);
        continue;
      }
      if (isDraft !== false || typeof isRead !== 'boolean' || !flag?.flagStatus) throw new ImportError(invalid);
      messages.set(id, {
        id, folder, receivedAt: Date.parse(item.receivedDateTime),
        direction: outbound ? 'Outbound' : 'Inbound',
        flags: { read: isRead, archived, starred: flag.flagStatus === 'flagged' },
        raw: () => original(get, folder, id),
      });
    }
    if (!page['@odata.nextLink']) {
      if (!page['@odata.deltaLink']) throw new ImportError(invalid);
      cursor.url = page['@odata.deltaLink'];
    }
  }
}

export async function outlook(mailbox: string) {
  const get = await connect();
  const profile = await (await get(root + '?$select=mail,userPrincipalName')).json();
  if ((profile.mail || profile.userPrincipalName)?.toLowerCase() !== mailbox) {
    throw new ConfigurationError('Signed-in account does not match --mailbox. Check the primary address and sign in again.');
  }

  const included = await mailboxFolders(get);
  const messages = new Map<string, OutlookMail>();
  // A move into an already scanned folder is visible on its next delta round.
  for (let round = 0; round < 2; round++) {
    for (const cursor of included.values()) await sync(get, cursor, messages);
  }
  return messages;
}
