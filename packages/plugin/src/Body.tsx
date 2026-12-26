import { readFile, type PluginClient } from '@comnipl/miloa-plugin-sdk';
import { useFiles, useMiloa } from '@comnipl/miloa-plugin-sdk/react';
import { Fragment, useEffect, useState } from 'react';
import { HtmlEmail, imageLimits, type EmailContent, type InlineImage } from './html-email/HtmlEmail';
import type { Mail } from './data';
import { single, type Actions } from './actions';
import { Icon, Status } from './ui';

async function content(client: PluginClient, email: Mail['email'], signal: AbortSignal): Promise<EmailContent> {
  const html = await (await readFile(client, email.htmlBody!, { signal })).text();
  const images: InlineImage[] = [];
  let remaining = imageLimits.total;
  for (const { contentId, file } of (email.inlineAssets ?? []).slice(0, imageLimits.count)) {
    signal.throwIfAborted();
    if (!remaining) break;
    const image = await readFile(client, file, { signal, maxBytes: Math.min(remaining, imageLimits.perImage) })
      .catch(() => null);
    if (image) {
      remaining -= image.size;
      images.push({ contentId, contentType: image.type, bytes: await image.arrayBuffer() });
    }
  }
  return { html, images };
}

interface Props {
  client: PluginClient;
  actions: Actions;
  mail: Mail;
  external: boolean;
  plain: boolean;
  showPlain: () => void;
  shortcut: (key: string) => void;
}

function PlainText({ body, open }: { body: string; open: (url: string) => void }) {
  // The Worker quotes punctuation for Markdown storage. Render the original text without interpreting markup.
  const text = body.replace(/\\([!-/:-@[-`{-~])/g, '$1');
  const parts = text.split(/(\b(?:https?:\/\/|mailto:|tel:)[^\s<>"。、！？（）［］「」『』【】〈〉《》〔〕]+)/gi);
  return <div className="plain">{parts.map((part, i) => {
    if (i % 2 === 0) return part;
    let href = part;
    let parentheses = 0;
    let brackets = 0;
    for (const char of href) {
      if (char === '(') parentheses++;
      if (char === ')') parentheses--;
      if (char === '[') brackets++;
      if (char === ']') brackets--;
    }
    while (href.length) {
      if (href.endsWith(')') && parentheses < 0) parentheses++;
      else if (href.endsWith(']') && brackets < 0) brackets++;
      else if (!/[.,!?;:]$/.test(href)) break;
      href = href.slice(0, -1);
    }
    const url = URL.parse(href);
    if (!url) return part;
    return <Fragment key={i}>
      <a className="link" href={url.href} onAuxClick={event => event.preventDefault()}
        onClick={event => { event.preventDefault(); open(url.href); }}>{href}</a>{part.slice(href.length)}
    </Fragment>;
  })}</div>;
}

export function Body({ client, actions, mail, external, plain, showPlain, shortcut }: Props) {
  const { email } = mail;
  const { permissions } = useMiloa();
  const denied = !!email.htmlBody && !permissions.api.includes('files:read');
  const html = !plain && !denied && !!email.htmlBody;
  const [result, setResult] = useState<EmailContent | 'error'>();
  const [attempt, retry] = useState(0);
  const [ready, setReady] = useState(false);
  const [opened, setOpened] = useState(false);
  const assets = JSON.stringify(email.inlineAssets);
  useEffect(() => {
    if (!html) return;
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    setReady(false);
    content(client, email, signal).then(value => {
      if (!signal.aborted) setResult(value);
    }, () => { if (!signal.aborted) setResult('error'); });
    return () => controller.abort();
  }, [client, html, email.htmlBody, assets, attempt]);

  useEffect(() => {
    if (opened || (html && !ready)) return;
    setOpened(true);
    if (!email.read) actions.change([single(mail)], { kind: 'read', value: true });
  }, [actions, email.read, html, mail, opened, ready]);

  if (!html) return <>
    {denied && <div className="banner">Showing plain text. File read permission is required to show HTML.</div>}
    <PlainText body={mail.body} open={actions.link} />
  </>;
  if (result === 'error') return <Status icon="alert" title="Couldn’t show the HTML version"
    message="You can try again or read the plain text.">
    <div className="line"><button className="button" onClick={showPlain}>Show plain text</button>
      <button className="button quiet" onClick={() => retry(attempt + 1)}>Try again</button></div>
  </Status>;
  if (!result) return <Status icon="spinner" title="Loading email" />;
  const allowed = permissions.external_images?.includes('*');
  return <>
    {external && !allowed && <div className="banner">External images are hidden. Image permission is required.</div>}
    <div className="html-body">
      <HtmlEmail onShortcut={shortcut} key={mail.id} {...result} externalImages={external && !!allowed}
        onLink={link => 'url' in link ? actions.link(link.url) : actions.notify({ title: 'Unsupported link type' })}
        onStatus={status => {
          setReady(status === 'ready');
          if (status === 'error') setResult('error');
        }} />
    </div>
  </>;
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return Math.round(bytes / 1024) + ' KB';
  return (bytes / 1024 ** 2).toFixed(1) + ' MB';
}

export function Attachments({ ids, actions }: { ids: string[]; actions: Actions }) {
  const { files, loading } = useFiles(ids);
  return <div className="attachments">
    <small>{ids.length} attachment{ids.length === 1 ? '' : 's'}</small>
    <div>{ids.map((id, i) => {
      const file = files[id];
      return <button key={i} onClick={() => actions.download(id)}>
        <Icon name={file?.content_type === 'application/pdf' ? 'pdf' : 'file'} />
        <span className="grow"><span className="clip">{file?.filename ?? 'Attachment ' + (i + 1)}</span>
          <small>{file ? size(file.size) : loading ? 'Loading…' : 'File information unavailable'}</small></span>
        <Icon name="download" />
      </button>;
    })}</div>
  </div>;
}
