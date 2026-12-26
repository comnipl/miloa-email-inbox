import { PluginRpcError, type PluginClient } from '@comnipl/miloa-plugin-sdk';
import type { Tag } from '@comnipl/miloa-plugin-contract';
import { useEffect, useRef, useState } from 'react';
import type { Change, Mailbox, Target, useMailList } from './data';
import type { Header } from './data/list';
import { Icon, Label, Menu, subjectLabel, Tool } from './ui';

export type Row = ReturnType<typeof useMailList>['rows'][number];
export type Selection = Pick<Row, 'thread' | 'latest' | 'members'>;
export const single = (mail: Header): Selection => ({ latest: mail, members: [mail] });
interface Notice { title: string; reason?: string; undo?: () => void }
interface Deletion { title: string; message: string; targets: Target[] }

function reason(error: unknown) {
  // The host preserves the workspace denial message but maps all API failures to api_error.
  if (error instanceof PluginRpcError && (error.code === 'permission_denied' ||
    (error.code === 'api_error' && error.message === 'insufficient permission'))) {
    return 'You don’t have permission to edit them.';
  }
  return 'Check your access and connection, then try again.';
}

export function useActions(client: PluginClient, box: Mailbox, clear: (ids: string[]) => void) {
  const [notice, notify] = useState<Notice>();
  const [deletion, setDeletion] = useState<Deletion>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => notify(undefined), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function apply(targets: Target[], change: Change, selection?: Selection[]) {
    const verb = { read: 'update', starred: 'update', archived: change.kind === 'archived' && !change.value
      ? 'restore' : 'archive', tag: 'tag', delete: 'delete' }[change.kind];
    try {
      const { failures, succeeded } = await box.change(targets, change);
      if (change.kind === 'delete' || change.kind === 'archived') clear(succeeded);
      if (failures.length) {
        notify({ title: `Couldn’t ${verb} ${failures.length} of ${failures.length + succeeded.length} emails`,
          reason: reason(failures[0]?.error) });
      } else if (selection && change.kind === 'archived') {
        const previous = new Set(selection.flatMap(row => row.members)
          .filter(mail => mail.archived === change.value).map(mail => mail.id));
        const undo = succeeded.filter(id => !previous.has(id)).map(id => ({ id }));
        const noun = selection.length === 1 ? selection[0]?.thread ? 'Thread' : 'Email' : `${succeeded.length} emails`;
        notify({ title: noun + (change.value ? ' archived' : ' restored'),
          reason: selection.length === 1 ? subjectLabel(selection[0]!.latest.email.subject) : undefined,
          undo: undo.length ? () => {
            notify(undefined);
            void apply(undo, { kind: 'archived', value: !change.value });
          } : undefined });
      }
    } catch (error) {
      notify({ title: `Couldn’t ${verb} emails`, reason: reason(error) });
    }
  }

  function change(selection: Selection[], change: Change) {
    if (!selection.length) return;
    const targets = selection.map(row => row.thread ?? { id: row.latest.id });
    if (change.kind !== 'delete') return void apply(targets, change, selection);
    void box.resolve(targets).then(ids => {
      if (!ids.size) return;
      const threads = selection.some(row => row.thread);
      const noun = threads ? 'thread' : 'email';
      const multiple = selection.length > 1;
      const subject = multiple ? 'these threads' : `“${subjectLabel(selection[0]!.latest.email.subject)}”`;
      const message = threads
        ? `All ${ids.size} email${ids.size === 1 ? '' : 's'} in ${subject} will be deleted, including archived ones.`
        : multiple ? 'These emails will be deleted.' : `${subject} will be deleted.`;
      setDeletion({
        title: `Delete ${multiple ? selection.length + ' ' + noun + 's' : 'this ' + noun}?`,
        message: message + (ids.size === 1 ? ' Its attachments stay' : ' Their attachments stay') + ' in your workspace storage.',
        targets: [...ids].map(id => ({ id })),
      });
    }).catch(error => notify({ title: 'Couldn’t load emails', reason: reason(error) }));
  }
  return {
    change, notify,
    open: (entry_id: string) => void client.request('ui.open_entry', { entry_id }).catch(() => notify({ title: 'Couldn’t open entry' })),
    download: (file_id: string) => void client.request('ui.download_file', { file_id }).catch(() =>
      notify({ title: 'Couldn’t download file', reason: 'Check your download permission and try again.' })),
    link: (url: string) => void client.request('ui.open_url', { url }).catch(() =>
      notify({ title: 'Couldn’t open link', reason: 'Check your permission to open links and try again.' })),
    feedback: <>
      {notice && <aside role="status" className="toast">
        <Icon name={notice.undo ? 'archive' : 'alert'} />
        <div className="grow"><div>{notice.title}</div><div className="clip muted">{notice.reason}</div></div>
        {notice.undo && <button onClick={notice.undo}>Undo</button>}
      </aside>}
      {deletion && <Confirm {...deletion} dismiss={() => setDeletion(undefined)}
        confirm={() => void apply(deletion.targets, { kind: 'delete' })} />}
    </>,
  };
}

function Confirm({ title, message, dismiss, confirm }: Deletion & { dismiss: () => void; confirm: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current!.showModal(); }, []);
  return <dialog ref={ref} aria-labelledby="question" onClose={dismiss}>
    <h2 id="question">{title}</h2><p>{message}</p>
    <div className="confirm">
      <button autoFocus onClick={dismiss}>Cancel</button>
      <button className="danger" onClick={() => { dismiss(); confirm(); }}>Delete</button>
    </div>
  </dialog>;
}

export type Actions = ReturnType<typeof useActions>;
export interface Controls { actions: Actions; selection: Selection[]; tags: readonly Tag[] }

export function Tags({ actions, selection, tags, add }: Controls & { add?: boolean }) {
  return <Menu label={add ? 'Add tag' : 'Tags'} className={add ? 'pill' : 'tool'}
    trigger={<><Icon name="hash" size={add ? 12 : 16} />{add && 'Add tag'}</>}>
    {!tags.length && <small>No other tags</small>}
    {tags.map(tag => {
      const has = selection.every(row => row.members.every(mail => mail.tags.includes(tag.id)));
      return <button key={tag.id} aria-pressed={has} onClick={() =>
        actions.change(selection, { kind: 'tag', tagId: tag.id, value: !has })}>
        <Label tag={tag} />{has && <Icon name="check" />}
      </button>;
    })}
  </Menu>;
}

export function Tools({ actions, selection, tags, bulk }: Controls & { bulk?: boolean }) {
  const archive = selection.some(row => row.members.some(m => !m.archived));
  const starred = selection.every(row => row.members.some(m => m.email.starred));
  const read = bulk && selection.some(row => row.members.some(m => !m.email.read));
  return <>
    <Tool label={archive ? 'Archive' : 'Move to Inbox'} icon="archive"
      action={() => actions.change(selection, { kind: 'archived', value: archive })} />
    <Tool label="Delete" icon="trash" action={() => actions.change(selection, { kind: 'delete' })} />
    <Tool label={read ? 'Mark as read' : 'Mark as unread'} icon={read ? 'read' : 'mail'}
      action={() => actions.change(selection, { kind: 'read', value: !!read })} />
    <Tool label={starred ? 'Unstar' : 'Star'} icon={starred ? 'starred' : 'star'}
      action={() => actions.change(selection, { kind: 'starred', value: !starred })} />
    <Tags actions={actions} selection={selection} tags={tags} />
  </>;
}
