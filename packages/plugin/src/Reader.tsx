import type { PluginClient } from '@comnipl/miloa-plugin-sdk';
import type { Tag } from '@comnipl/miloa-plugin-contract';
import { useState } from 'react';
import type { useConversation, Mail } from './data';
import { single, Tags, Tools, type Actions } from './actions';
import { Body, Attachments } from './Body';
import { dateLabel, Icon, Label, Menu, sender, Status, subjectLabel, Tool, timeLabel } from './ui';

interface ReaderProps {
  client: PluginClient;
  conversation: ReturnType<typeof useConversation>;
  tags: readonly Tag[];
  actions: Actions;
  external: boolean;
  back: () => void;
  shortcut: (key: string) => void;
}

function Options({ mail, actions, plain, toggle }: {
  mail: Mail; actions: Actions; plain: boolean; toggle: () => void;
}) {
  const { email } = mail;
  return <Menu label="More email actions" trigger={<Icon name="more" />}>
    {email.htmlBody && <button onClick={toggle}><Icon name="pdf" />{plain ? 'Show HTML' : 'Show as plain text'}</button>}
    <button onClick={() => actions.change([single(mail)], { kind: 'read', value: false })}>
      <Icon name="mail" />Mark as unread</button>
    <button onClick={() => actions.open(mail.id)}><Icon name="entry" />Open entry</button>
    {email.rawEml && <button onClick={() => actions.download(email.rawEml!)}><Icon name="download" />Download original</button>}
    <hr /><button className="red" onClick={() => actions.change([single(mail)], { kind: 'delete' })}>
      <Icon name="trash" />Delete this email</button>
  </Menu>;
}

function Card({ client, mail, actions, external, initial, shortcut }: Pick<ReaderProps, 'client' | 'actions' | 'external' | 'shortcut'> & {
  mail: Mail; initial: boolean;
}) {
  const { email } = mail;
  const [expanded, expand] = useState(initial);
  const [plain, setPlain] = useState(!email.htmlBody);
  const [details, showDetails] = useState(false);
  const name = sender(mail);
  const avatar = <span className="avatar" data-color={name.charCodeAt(0) % 2}>{Array.from(name)[0]?.toUpperCase()}</span>;
  if (!expanded) return <button className="card collapsed" onClick={() => expand(true)} aria-expanded={false}>
    {avatar}<b className="clip">{name}</b><span className="clip grow">{email.snippet}</span>
    <small>{dateLabel(email.receivedAt)}</small>
  </button>;
  return <article className={'card' + (plain ? '' : ' paper')}>
    <header>
      <div className="identity grow">
        {avatar}<span>
          <button className="line" onClick={() => expand(false)} aria-expanded>
            <b className="clip">{name}</b><small className="clip">{email.fromName && email.fromAddress}</small>
          </button>
          <button className="line" aria-label="Recipient details" onClick={() => showDetails(!details)} aria-expanded={details}>
            <small className="clip">to {[...(email.to ?? []), ...(email.cc ?? [])].join(', ') || email.account}</small>
            <Icon name="down" size={12} />
          </button>
        </span>
      </div>
      <small>{dateLabel(email.receivedAt, true)}</small>
      <Tool icon={email.starred ? 'starred' : 'star'} label={email.starred ? 'Unstar email' : 'Star email'}
        action={() => actions.change([single(mail)], { kind: 'starred', value: !email.starred })} />
      <Options mail={mail} actions={actions} plain={plain} toggle={() => setPlain(!plain)} />
    </header>
    {details && <div className="addresses">
      <div>From: {email.fromAddress || name}</div><div>To: {email.to?.join(', ')}</div>
      {!!email.cc?.length && <div>Cc: {email.cc.join(', ')}</div>}
      <div>Received: {new Date(email.receivedAt).toLocaleDateString('en-US')}, {timeLabel(new Date(email.receivedAt))}</div>
    </div>}
    {email.importWarnings && <div className="banner">
      <Icon name="alert" /><span className="grow"><b>Only part of this email was imported</b>
        <small>{email.importWarnings}</small></span>
      {email.rawEml && <button className="button" onClick={() => actions.download(email.rawEml!)}>Download original</button>}
    </div>}
    <Body shortcut={shortcut} client={client} actions={actions} mail={mail} plain={plain} showPlain={() => setPlain(true)} external={external} />
    {!!email.attachments?.length && <Attachments ids={email.attachments} actions={actions} />}
  </article>;
}

function Conversation({ client, conversation, tags, actions, external, back, shortcut }: ReaderProps) {
  const { selection } = conversation;
  const active = selection[0];
  const [initial] = useState(active?.latest.id);
  if (!active) return <Status icon="empty" title="This email is no longer available">
    <button className="button" onClick={back}>Back to list</button></Status>;
  const { latest, members: messages } = active;
  const labels = tags.filter(tag => messages.some(m => m.tags.includes(tag.id)));
  return <>
    <div className="toolbar">
      <button className="tool back" aria-label="Back to list" onClick={back}><Icon name="back" /></button>
      <Tools selection={selection} actions={actions} tags={tags} />
      <span className="spacer" />
      <Tool label="Open entry" icon="entry" action={() => actions.open(latest.id)} />
      <Menu label="More actions" trigger={<Icon name="more" />}>
        <button onClick={() => actions.change(selection, { kind: 'read', value: true })}><Icon name="read" />Mark as read</button>
        <button onClick={back}><Icon name="close" />Close</button>
      </Menu>
    </div>
    <div className="conversation">
      <h1>{subjectLabel(latest.email.subject)}</h1>
      <div className="labels">{labels.map(tag => <Label key={tag.id} tag={tag} />)}
        <Tags add selection={selection} actions={actions} tags={tags} /></div>
      {messages.map(mail => <Card key={mail.id} client={client} actions={actions} mail={mail}
        external={external} shortcut={shortcut} initial={mail.id === initial} />)}
    </div>
  </>;
}

export function Reader(props: ReaderProps) {
  const { loading, error, refresh } = props.conversation;
  if (error && loading) return <Status icon="alert" title="Couldn’t load emails">
    <button className="button" onClick={refresh}>Try again</button>
    <button className="button" onClick={props.back}>Back to list</button></Status>;
  if (loading) return <Status icon="spinner" title="Loading email" />;
  return <Conversation {...props} />;
}
