import type { PluginClient } from '@comnipl/miloa-plugin-sdk';
import type { Tag } from '@comnipl/miloa-plugin-contract';
import { useMiloa } from '@comnipl/miloa-plugin-sdk/react';
import type { EmailIds } from '@inbox/schema';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useConversation, useEmailBinding, useMailbox, useMailList, useUnreadCount, type Mailbox, type Query } from './data';
import { useActions, Tools, type Row } from './actions';
import { List, Loading } from './List';
import { Reader } from './Reader';
import { Search } from './Search';
import { preferences } from './Settings';
import { Icon, Menu, Status, Tool } from './ui';

const folders = { inbox: 'Inbox', starred: 'Starred', all: 'All Mail' };

function Account({ box, account, active, choose }: {
  box: Mailbox; account: string; active: boolean; choose: () => void;
}) {
  const { data } = useUnreadCount(box, account);
  return <button aria-pressed={active} onClick={choose}>{account}{!!data && <small>{data}</small>}</button>;
}

function useAccounts(box: Mailbox, rows: Row[]) {
  const [accounts, setAccounts] = useState<string[]>([]);
  useEffect(() => {
    const names = new Set(rows.map(row => row.latest.email.account).filter((s): s is string => !!s));
    setAccounts(previous => [...names].some(name => !previous.includes(name))
      ? [...new Set([...previous, ...names])].sort() : previous);
  }, [rows]);
  useEffect(() => {
    const controller = new AbortController();
    void box.accounts(controller.signal).then(names => {
      if (!controller.signal.aborted) setAccounts(previous => [...new Set([...previous, ...names])].sort());
    }).catch(() => {});
    return () => controller.abort();
  }, [box]);
  return accounts;
}

function MailView({ client, box, tags }: { client: PluginClient; box: Mailbox; tags: readonly Tag[] }) {
  const { config } = useMiloa();
  const options = preferences(config);
  const [query, setQuery] = useState<Query>({ mode: options.mode, folder: 'inbox' });
  const [search, setSearch] = useState(false);
  const [text, setText] = useState('');
  const [opened, setOpened] = useState<Row>();
  const [cursor, setCursor] = useState<string>();
  const [selected, select] = useState(new Set<string>());
  const lastRow = useRef<{ key: string; index: number } | null>(null);
  const main = useRef<HTMLElement>(null);
  const [focusSearch, requestSearchFocus] = useState(false);
  useLayoutEffect(() => {
    if (!focusSearch) return;
    main.current?.querySelector<HTMLInputElement>('.search input')?.focus();
    requestSearchFocus(false);
  }, [focusSearch]);
  const scroll = useRef<HTMLDivElement>(null);
  const list = useMailList(box, { ...query, text });
  const conversation = useConversation(box, opened?.latest.id, opened?.thread);
  const accounts = useAccounts(box, list.rows);
  const { data: unread } = useUnreadCount(box);
  const selection = list.rows.filter(row => selected.has(row.key));
  const bulk = selection.length > 0;
  const currentKey = bulk ? cursor : opened?.key;
  const index = list.rows.findIndex(row => row.key === currentKey);
  useLayoutEffect(() => {
    lastRow.current = null;
  }, [query, text]);
  useLayoutEffect(() => {
    if (currentKey && index >= 0) lastRow.current = { key: currentKey, index };
  }, [currentKey, index, query, text]);
  const actions = useActions(client, box, ids => {
    const changed = new Set(ids);
    setOpened(current => current && changed.has(current.latest.id) ? undefined : current);
    select(current => {
      if (current !== selected) return current;
      const remaining = new Set(current);
      for (const row of selection) {
        if (row.members.every(mail => changed.has(mail.id))) remaining.delete(row.key);
      }
      return remaining;
    });
  });
  useEffect(() => {
    const timer = setTimeout(() => setText(query.text?.trim() ?? ''), 250);
    return () => clearTimeout(timer);
  }, [query.text]);
  function set(patch: Query) {
    setQuery(previous => ({ ...previous, ...patch }));
    select(new Set());
    setCursor(undefined);
    scroll.current?.scrollTo(0, 0);
  }
  function openSearch() {
    select(new Set());
    if (matchMedia('(width < 720px)').matches) setOpened(undefined);
    setSearch(true);
    requestSearchFocus(true);
  }
  function closeSearch() {
    setSearch(false);
    setText('');
    set({ text: '', unread: false, starred: false, attachments: false, since: undefined, before: undefined });
  }
  function toggle(row: Row) {
    const next = new Set(selection.map(item => item.key));
    if (!next.delete(row.key)) next.add(row.key);
    select(next);
    setCursor(row.key);
  }
  function open(row: Row) {
    setOpened(row);
    setCursor(row.key);
  }
  function shortcut(key: string) {
    if (document.querySelector('dialog[open], :popover-open')) return;
    if (key === 'escape') {
      if (bulk) select(new Set());
      else if (search) closeSearch();
      else {
        setOpened(undefined);
        setCursor(undefined);
      }
      return;
    }
    const current = list.rows[index];
    const target = bulk ? selection : conversation.loading && current ? [current] : conversation.selection;
    switch (key) {
      case '/':
        openSearch();
        break;
      case 'x':
      case 'j':
      case 'k': {
        if (key === 'x' && current) {
          toggle(current);
          break;
        }
        const last = lastRow.current;
        const anchor = index >= 0 ? index : list.rows.findIndex(row => row.key === last?.key);
        const position = anchor >= 0 ? anchor : last?.index ?? 0;
        const offset = key === 'k' ? -1 : key === 'j' && anchor >= 0 ? 1 : 0;
        const nextIndex = Math.min(list.rows.length - 1, Math.max(0, position + offset));
        const next = list.rows[nextIndex];
        if (next) {
          scroll.current?.querySelectorAll('.row')[nextIndex]?.scrollIntoView({ block: 'nearest' });
          if (key === 'x') toggle(next);
          else if (bulk) setCursor(next.key);
          else open(next);
        }
        break;
      }
      case 'e': actions.change(target, { kind: 'archived', value: true }); break;
      case '#': actions.change(target, { kind: 'delete' }); break;
      case 's': actions.change(target, { kind: 'starred', value: !target.every(row => row.members.some(mail => mail.email.starred)) }); break;
      case 'u': actions.change(target, { kind: 'read', value: false }); break;
      default: return;
    }
    return true;
  }
  useEffect(() => {
    function handle(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key !== 'Escape' && event.target instanceof Element &&
        event.target.closest('input,textarea,select,[contenteditable]')) return;
      if (shortcut(event.key.toLowerCase())) event.preventDefault();
    }
    document.addEventListener('keydown', handle);
    return () => document.removeEventListener('keydown', handle);
  });
  const folder = query.folder === 'all' || query.folder === 'starred' ? query.folder : 'inbox';
  return <main ref={main} tabIndex={-1} className={opened ? 'reading' : ''}>
    <section className="mailbox" aria-label="Mail list">
      {bulk ? <div className="toolbar bulk">
        <button className="select-all" aria-label="Select all loaded emails" onClick={() =>
          select(selection.length === list.rows.length ? new Set() : new Set(list.rows.map(row => row.key)))}>
          {selection.length === list.rows.length ? <Icon name="check" size={12} /> : '−'}</button>
        <span className="grow">{selection.length} selected</span>
        <Tools actions={actions} selection={selection} tags={tags} bulk />
        <Tool label="End selection" icon="close" action={() => select(new Set())} />
      </div> : search ? <Search query={query} set={set} accounts={accounts} close={closeSearch} /> :
        <div className="toolbar">
          <Menu label="Mailbox" className="folder" trigger={<>
            <Icon name={folder === 'starred' ? 'star' : folder === 'all' ? 'mail' : 'inbox'} />
            {folders[folder]}{folder === 'inbox' && !!unread && <small>{unread}</small>}
            <Icon name="down" size={14} /></>}>
            {(['inbox', 'starred', 'all'] as const).map(key =>
              <button key={key} onClick={() => set({ folder: key })}>{folders[key]}</button>)}
          </Menu>
          <span className="grow" />
          <Tool label="Search" icon="search" action={openSearch} />
          <Tool label="Filter emails" icon="filter" action={openSearch} />
          <div className="segmented">
            <Tool label="Threads" icon="threads" active={query.mode === 'threads'} action={() => set({ mode: 'threads' })} />
            <Tool label="Messages" icon="mail" active={query.mode === 'messages'} action={() => set({ mode: 'messages' })} />
          </div>
        </div>}
      {(!search || bulk) && <div className="accounts">
        <button aria-pressed={!query.account} onClick={() => set({ account: undefined })}>All accounts</button>
        {accounts.map(account => <Account key={account} box={box} account={account} active={query.account === account}
          choose={() => set({ account })} />)}
      </div>}
      <List search={search} list={list} tags={tags} selected={bulk ? selected : new Set()} toggle={toggle} open={open}
        openEntry={actions.open} current={opened?.key} cursor={currentKey} query={{ ...query, text }} scroll={scroll} />
    </section>
    <section className="reader" aria-label="Reading pane">
      {opened ? <Reader key={JSON.stringify([opened.key, opened.latest.id])} conversation={conversation}
        shortcut={key => {
          main.current?.focus({ preventScroll: true });
          shortcut(key);
        }} tags={tags} actions={actions} external={options.externalImages}
        client={client} back={() => { setOpened(undefined); setCursor(undefined); }} /> :
        <Status icon="empty" title="Select an email to read" />}
    </section>
    {actions.feedback}
  </main>;
}

function Connected({ client, ids, tags }: { client: PluginClient; ids: EmailIds; tags: readonly Tag[] }) {
  const { mailbox, watch } = useMailbox(client, ids);
  if (watch.error) return <Status icon="alert" title="Couldn’t load emails" message="Check your permission to read entries." />;
  if (!mailbox) return <Loading />;
  return <MailView client={client} box={mailbox} tags={tags.filter(t => t.kind === 'tag' && t.id !== ids.tagId)} />;
}

export function Inbox({ client }: { client: PluginClient }) {
  const { ids, tags, loading } = useEmailBinding(client);
  if (loading) return <Loading />;
  if (!ids) return <Status icon="mail" title="This view isn’t set up yet"
    message="It couldn’t find an Email tag you can read. Choose the tag in the view settings, or ask a workspace admin for access." />;
  return <Connected key={JSON.stringify(ids)} client={client} tags={tags} ids={ids} />;
}
