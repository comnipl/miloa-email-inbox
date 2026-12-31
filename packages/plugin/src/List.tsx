import type { Tag } from '@comnipl/miloa-plugin-contract';
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Problem, Query, useMailList } from './data';
import type { Row } from './actions';
import { dateLabel, folders, Icon, Label, sender, Status, subjectLabel } from './ui';

export function Loading() {
  return <div className="skeleton" role="status" aria-label="Loading emails">
    {Array.from({ length: 10 }, (_, i) => <div key={i}><span /><span /></div>)}
  </div>;
}

function Problems({ problems, open }: { problems: Problem[]; open: (id: string) => void }) {
  const [expanded, set] = useState(false);
  return <div className="problems">
    <button aria-expanded={expanded} onClick={() => set(!expanded)}>
      <Icon name="alert" size={14} />
      <b className="grow">{problems.length} email{problems.length === 1 ? '' : 's'} can’t be shown</b>
      <Icon name="down" size={12} />
    </button>
    {expanded && <>
      <small>Some of their fields are missing or invalid. Open the entry to check it.</small>
      {problems.map(item => <button key={item.id} onClick={() => open(item.id)}>
        <span className="clip grow">{subjectLabel(item.subject)}</span><Icon name="entry" size={14} />
      </button>)}
    </>}
  </div>;
}

interface ListProps {
  search: boolean;
  list: ReturnType<typeof useMailList>;
  query: Query;
  tags: readonly Tag[];
  current?: string;
  cursor?: string;
  selected: Set<string>;
  toggle: (row: Row) => void;
  open: (row: Row) => void;
  openEntry: (id: string) => void;
  scroll: RefObject<HTMLDivElement | null>;
}

function Item({ row, query, tags, selected, toggle, open, current, cursor }: Pick<ListProps,
  'query' | 'tags' | 'selected' | 'toggle' | 'open' | 'current' | 'cursor'> & { row: Row }) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const held = useRef(false);
  function cancel() { clearTimeout(timer.current); }
  useEffect(() => cancel, []);
  const { latest, members, key } = row;
  const checked = selected.has(key);
  const subject = subjectLabel(latest.email.subject);
  const active = selected.size ? checked : current === key;
  const labels = tags.filter(tag => members.some(mail => mail.tags.includes(tag.id)));
  const names = query.folder === 'sent' ? ['To: ' + ([...latest.email.to ?? [], ...latest.email.cc ?? []].join(', ') || 'Unknown recipient')]
    : [...new Set(members.map(sender))];
  return <div className={'row' + (row.unread ? ' unread' : '') + (active ? ' active' : '')}
    data-cursor={cursor === key}>
    <button className="check" role="checkbox" aria-checked={checked} aria-label={'Select ' + subject}
      onClick={() => toggle(row)}><span>{checked && <Icon name="check" size={12} />}</span></button>
    <button className="summary" aria-current={current === key} aria-label={(row.unread ? 'Unread, ' : '') + names.join(', ') + ', ' + subject}
      onPointerDown={event => {
        held.current = false;
        if (event.pointerType === 'touch') timer.current = setTimeout(() => {
          held.current = true;
          toggle(row);
        }, 500);
      }} onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel}
      onContextMenu={e => { if (held.current) e.preventDefault(); }}
      onClick={() => {
        if (!held.current) (selected.size ? toggle : open)(row);
        held.current = false;
      }}>
      <span className="line">
        <span className="clip">{names.join(', ')}</span>{row.count > 1 && <small>{row.count}</small>}
        <span className="grow" />
        {members.some(m => m.email.attachments?.length) && <Icon name="clip" size={14} />}
        <small>{dateLabel(latest.email.receivedAt)}</small>
      </span>
      <span className="line preview"><span className="clip grow"><b>{subject}</b>
        {latest.email.snippet && <span className="muted"> — {latest.email.snippet}</span>}</span>
        {row.starred && <Icon name="starred" size={14} />}</span>
      {!!labels.length && <span className="labels">{labels.map(tag => <Label key={tag.id} tag={tag} />)}</span>}
    </button>
  </div>;
}

export function List(props: ListProps) {
  const { list, query, selected, scroll } = props;
  const empty = !list.rows.length && !list.problems.length;
  const searching = !!(query.text?.trim() || query.unread || query.starred || query.attachments ||
    query.since || query.before || (props.search && query.account));
  const first = () => {
    scroll.current?.scrollTo(0, 0);
    void list.first();
  };
  const folder = folders[query.folder ?? 'inbox'];
  return <div className="list grow">
    {!!list.arrivals && <button className="new" onClick={first}>
      <Icon name="down" size={14} />{list.arrivals} new email{list.arrivals === 1 ? '' : 's'}</button>}
    <div ref={scroll} className={'scroll' + (selected.size ? ' selecting' : '')}>
      {list.hasEarlier && <button className="button" onClick={first}>Back to newest</button>}
      {!!list.problems.length && <Problems problems={list.problems} open={props.openEntry} />}
      {list.rows.map(row => <Item key={row.key} {...props} row={row} />)}
      {list.error ? <Status icon="alert" title="Couldn’t load emails" message="Check your connection, then try again.">
        <button className="button" onClick={list.refresh}>Try again</button>
      </Status> : empty && (list.loading || list.hasMore) ? searching
        ? <Status icon="spinner" title="Still searching"
          message={query.text && query.in?.has('recipient') ? 'No matches so far. Searching recipients can take a while in a large mailbox.' : 'No matches so far.'} />
        : list.loading && <Loading /> : empty && !list.arrivals &&
          <Status icon="inbox" title={searching ? 'No matches' : 'No emails in ' + folder.name}
            message={searching ? 'Try another search.' : folder.empty} />}
      {list.hasMore && !list.error && <div className="more-results">
        {searching && <small>Older emails haven’t been searched yet.</small>}
        <button className="button" disabled={list.loading} onClick={list.loadMore}>
          {searching ? 'Keep searching' : 'Load more'}</button>
      </div>}
    </div>
  </div>;
}
