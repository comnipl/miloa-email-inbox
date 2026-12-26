import { useState } from 'react';
import { defaults, type Query, type SearchField } from './data/search';
import { Icon, Menu, Tool } from './ui';

const names = {
  subject: 'Subject', sender: 'Sender', snippet: 'Beginning of email', recipient: 'Recipients',
};
const fields = Object.keys(names) as SearchField[];

function midnight(value: string, next = false) {
  if (!value) return;
  const date = new Date(value + 'T00:00:00');
  if (next) date.setDate(date.getDate() + 1);
  return date.toISOString();
}

function inputDate(time?: string, previous = false) {
  if (!time) return '';
  const date = new Date(time);
  if (previous) date.setDate(date.getDate() - 1);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

export function Search({ query, set, accounts, close }: {
  query: Query; set: (query: Query) => void; accounts: string[]; close: () => void;
}) {
  const [filters, setFilters] = useState(true);
  const targets = query.in ?? defaults;
  const selected = fields.filter(field => targets.has(field));
  const since = inputDate(query.since);
  const until = inputDate(query.before, true);
  return <div className="search">
    <div className="toolbar">
      <div className="input grow"><Icon name="search" size={14} />
        <input autoFocus aria-label="Search emails" placeholder="Search emails" value={query.text ?? ''}
          onChange={e => set({ text: e.target.value })} />
        <Tool label="Close search" icon="close" action={close} />
      </div>
      <Tool label="Filters" icon="filter" active={filters} action={() => setFilters(!filters)} />
    </div>
    {filters && <div className="chips">
      <Menu label="Account" className={'pill' + (query.account ? ' active' : '')} trigger={query.account || 'All accounts'}>
        <button onClick={() => set({ account: undefined })}>All accounts</button>
        {accounts.map(account => <button key={account} onClick={() => set({ account })}>{account}</button>)}
      </Menu>
      {(['attachments', 'unread', 'starred'] as const).map(key =>
        <button className="pill" key={key} aria-pressed={!!query[key]} onClick={() => set({ [key]: !query[key] })}>
          {{ attachments: 'Has attachment', unread: 'Unread', starred: 'Starred' }[key]}</button>)}
      <Menu label="Date range" className={'pill' + (since || until ? ' active' : '')}
        trigger={since || until ? (since || '…') + ' – ' + (until || '…') : 'Any time'}>
        <label>From<input type="date" value={since} max={until} onChange={e => set({ since: midnight(e.target.value) })} /></label>
        <label>Through<input type="date" value={until} min={since} onChange={e => set({ before: midnight(e.target.value, true) })} /></label>
        <button onClick={() => set({ since: undefined, before: undefined })}>Any time</button>
      </Menu>
    </div>}
    <Menu label="Search in" className="targets" stayOpen trigger={<>
      In <span className="clip">{new Intl.ListFormat('en').format(selected.map(key => names[key].toLowerCase()))}</span>
      <Icon name="down" size={12} />
    </>}>
      <small>Search in</small>
      {fields.map(key => <label key={key} title={key === 'snippet' ? 'First 1 KiB (about 340 Japanese characters)' : undefined}>
        <input type="checkbox" checked={targets.has(key)} disabled={targets.has(key) && targets.size === 1}
          onChange={() => {
            const next = new Set(targets);
            if (!next.delete(key)) next.add(key);
            set({ in: next });
          }} />
        {names[key]}{key === 'recipient' && <small>Slower</small>}
      </label>)}
    </Menu>
  </div>;
}
