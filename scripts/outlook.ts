import { setTimeout } from 'node:timers/promises';
import { isImportReceivedAt, MAX_IMPORT_BYTES } from '@inbox/schema';
import { ConfigurationError, ImportError, retryDelay, type SourceMail } from './import';
import { signIn } from './outlook-auth';

const graph = 'https://graph.microsoft.com';
const root = graph + '/v1.0/me';
const folders = root + '/mailFolders';
const fields = 'id,receivedDateTime,isRead,isDraft,flag';
const invalid = 'Unexpected Microsoft Graph response. Run the command again.';

async function connect() {
  const token = await signIn();
  return async function get(url: string, optional = false) {
    if (typeof url !== 'string' || !url.startsWith(graph + '/')) throw new ConfigurationError(invalid);
    let refreshed = false;
    let access = await token();
    let retries = 0;
    for (;;) {
      const response = await fetch(url, {
        headers: { Authorization: 'Bearer ' + access, Prefer: 'IdType="ImmutableId", odata.maxpagesize=100' },
        redirect: 'error', signal: AbortSignal.timeout(120_000),
      }).catch(() => { throw new ImportError('Microsoft Graph request failed. Check the connection and try again.'); });
      if (response.ok || (optional && response.status === 404)) return response;
      await response.body?.cancel();
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        access = await token(true);
        continue;
      }
      if ((response.status === 429 || response.status === 503) && retries < 3) {
        const delay = retryDelay(response);
        const wait = Number.isNaN(delay) ? 1000 * 2 ** retries : Math.max(0, delay);
        if (wait > 2_147_483_647) throw new ConfigurationError('Graph requested a long wait. Try again later.');
        retries++;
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
  id: string; parentFolderId?: string; receivedDateTime?: string; isRead?: boolean; isDraft?: boolean;
  flag?: { flagStatus: string }; '@removed'?: unknown;
};

type Cursor = { id: string; outbound: boolean; archived: boolean; url: string };
type Page<T> = { value: T[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string };

async function* pages<T>(get: Get, url: string) {
  for (;;) {
    const page: Page<T> = await (await get(url)).json();
    if (!Array.isArray(page.value)) throw new ImportError(invalid);
    yield page;
    if (page['@odata.nextLink'] === undefined) return;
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
    if (typeof id !== 'string' || !id) throw new ImportError(invalid);
    return id;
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
        if (typeof id !== 'string' || !id || !Number.isInteger(childFolderCount)) throw new ImportError(invalid);
        if (excluded.has(id) || included.has(id) || folder['@odata.type'] === '#microsoft.graph.mailSearchFolder') continue;
        const outbound = parentSent || id === sent;
        const path = folders + '/' + encodeURIComponent(id);
        included.set(id, {
          id, outbound, archived: id !== inbox,
          url: path + '/messages/delta?$select=' + fields,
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

async function sync(get: Get, cursor: Cursor, messages: Map<string, Message>) {
  for await (const page of pages<Message>(get, cursor.url)) {
    for (const item of page.value) {
      const { id } = item;
      if (typeof id !== 'string' || !id) throw new ImportError(invalid);
      const previous = messages.get(id);
      if (item['@removed']) {
        // Graph reports both moves and deletions as removals from the source folder.
        if (!previous || previous.parentFolderId === cursor.id) messages.set(id, { id });
      } else if (item.isDraft === true) {
        messages.delete(id);
      } else {
        const base = previous?.parentFolderId === cursor.id ? previous : undefined;
        messages.set(id, { ...base, ...item, parentFolderId: cursor.id });
      }
    }
    if (page['@odata.nextLink'] === undefined) {
      if (!page['@odata.deltaLink']) throw new ImportError(invalid);
      cursor.url = page['@odata.deltaLink'];
    }
  }
}

async function readMailbox(get: Get, mailbox: string) {
  const profile = await (await get(root + '?$select=mail,userPrincipalName')).json();
  if ((profile.mail || profile.userPrincipalName)?.toLowerCase() !== mailbox) {
    throw new ConfigurationError('Signed-in account does not match --mailbox. Check the primary address and sign in again.');
  }

  const included = await mailboxFolders(get);
  const messages = new Map<string, Message>();
  for (let round = 0; round < 2; round++) {
    for (const cursor of included.values()) await sync(get, cursor, messages);
  }

  const result: SourceMail[] = [];
  for (const [id, delta] of messages) {
    let item = delta;
    if (item.isDraft === undefined || item.isRead === undefined || item.flag === undefined || item.receivedDateTime === undefined) {
      const response = await get(root + '/messages/' + encodeURIComponent(id) + '?$select=parentFolderId,' + fields, true);
      if (response.status === 404) {
        await response.body?.cancel();
        continue;
      }
      item = await response.json();
      if (item.id !== id) throw new ImportError(invalid);
    }
    const { parentFolderId, isRead, isDraft, receivedDateTime, flag } = item;
    if (typeof parentFolderId !== 'string' || !parentFolderId) throw new ImportError(invalid);
    const folder = included.get(parentFolderId);
    if (!folder || isDraft === true) continue;
    const receivedAt = typeof receivedDateTime === 'string' ? Date.parse(receivedDateTime) : NaN;
    if (isDraft !== false || typeof isRead !== 'boolean' || !flag?.flagStatus || !isImportReceivedAt(receivedAt)) {
      throw new ImportError(invalid);
    }
    result.push({
      id, receivedAt, direction: folder.outbound ? 'Outbound' : 'Inbound',
      flags: { read: isRead, archived: folder.archived, starred: flag.flagStatus === 'flagged' },
      raw: () => original(get, parentFolderId, id),
    });
  }
  return result;
}

export async function outlook(mailbox: string) {
  const get = await connect();
  try {
    return await readMailbox(get, mailbox);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(invalid);
  }
}
