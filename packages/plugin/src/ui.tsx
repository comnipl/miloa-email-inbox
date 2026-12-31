import type { Tag } from '@comnipl/miloa-plugin-contract';
import { useId, useRef, type ReactNode } from 'react';
import type { Query } from './data';

export const folders = {
  inbox: { name: 'Inbox', icon: 'inbox', empty: 'New emails will appear here.' },
  starred: { name: 'Starred', icon: 'star', empty: 'Starred emails will appear here.' },
  sent: { name: 'Sent', icon: 'sent', empty: 'Sent emails you import will appear here.' },
  archive: { name: 'Archive', icon: 'archive', empty: 'Archived emails will appear here.' },
  all: { name: 'All Mail', icon: 'mail', empty: 'New emails will appear here.' },
} satisfies Record<NonNullable<Query['folder']>, { name: string; icon: string; empty: string }>;

const icons = import.meta.glob<string>('./icons/*.svg', { eager: true, import: 'default', query: '?inline' });

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  const mask = `url("${icons['./icons/' + name + '.svg']}") center / contain no-repeat`;
  return <span aria-hidden className={'icon ' + name} style={{ width: size, height: size, mask }} />;
}

export function Tool({ label, icon, action, active }: {
  label: string; icon: string; action: () => void; active?: boolean;
}) {
  return <button className="tool" aria-label={label} title={label} aria-pressed={active} onClick={action}>
    <Icon name={icon} />
  </button>;
}

export function Menu({ label, trigger, children, className = 'tool', stayOpen }: {
  label: string; trigger: ReactNode; children: ReactNode; className?: string; stayOpen?: boolean;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={button} className={className} popoverTarget={id} aria-label={label} title={label}>{trigger}</button>
    <div id={id} popover="auto" className="menu" aria-label={label} onToggle={event => {
      const menu = event.currentTarget;
      if (!menu.matches(':popover-open')) return;
      const rect = button.current!.getBoundingClientRect();
      const top = rect.bottom + 4;
      menu.style.left = Math.max(6, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
      menu.style.top = Math.max(4, top + menu.offsetHeight <= innerHeight ? top : rect.top - menu.offsetHeight - 4) + 'px';
      menu.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true });
    }} onClick={event => {
      if (!stayOpen && (event.target as Element).closest('button')) event.currentTarget.hidePopover();
    }}>{children}</div>
  </>;
}

export function Label({ tag }: { tag: Tag }) {
  return <span className="pill label" data-color={tag.color}>
    <Icon name="hash" size={12} /><span className="clip">{tag.name}</span>
  </span>;
}

export function Status({ icon, title, message, children }: {
  icon: string; title: string; message?: string; children?: ReactNode;
}) {
  return <div className="status" role="status">
    <Icon name={icon} size={20} /><strong>{title}</strong>
    {message && <small>{message}</small>}{children}
  </div>;
}

export const subjectLabel = (subject?: string) => subject || '(No Subject)';

export const sender = (mail: { email: { fromName?: string; fromAddress?: string } }) =>
  mail.email.fromName || mail.email.fromAddress || 'Unknown sender';

export const timeLabel = (date: Date) => `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;

export function dateLabel(timestamp: string, detail = false) {
  const date = new Date(timestamp);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return (detail ? 'Today, ' : '') + timeLabel(date);
  }
  now.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) return 'Yesterday';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
