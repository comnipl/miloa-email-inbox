import { definePlugin } from '@comnipl/miloa-plugin-sdk/react';
import { useState } from 'react';
import { HtmlEmail } from '../HtmlEmail';
import type { EmailLink, EmailStatus } from '../HtmlEmail';
import { startEmailRenderer } from '../renderer';

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgCPj1HwAD6AJKke826gAAAABJRU5ErkJggg==';
const images = [{
  contentId: 'logo@example.test',
  contentType: 'image/png',
  bytes: Uint8Array.from(atob(pixel), char => char.charCodeAt(0)).buffer,
}];

function View() {
  const [external, setExternal] = useState(false);
  const [status, setStatus] = useState<EmailStatus>();
  const [links, setLinks] = useState<EmailLink[]>([]);
  const [html, setHtml] = useState('');
  return <>
    <textarea aria-label="Message" onChange={e => setHtml(e.target.value)} />
    <button onClick={() => setExternal(!external)}>Toggle external images</button>
    <output>{status}</output>
    <pre>{JSON.stringify(links)}</pre>
    {html && <HtmlEmail html={html} images={images} externalImages={external} onStatus={setStatus}
      onLink={link => setLinks(previous => [...previous, link])} />}
  </>;
}

if (document.documentElement.hasAttribute('data-email')) startEmailRenderer();
else definePlugin({ View });
