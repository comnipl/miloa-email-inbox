import { createPluginClient } from '@comnipl/miloa-plugin-sdk';
import { MiloaProvider } from '@comnipl/miloa-plugin-sdk/react';
import { createRoot } from 'react-dom/client';
import { startEmailRenderer } from './html-email/renderer';
import { Inbox } from './Inbox';
import { Settings } from './Settings';
import './styles.css';

async function start() {
  const client = await createPluginClient();
  const root = document.getElementById('root')!;
  const settings = client.init.mode === 'settings';
  if (settings) {
    new ResizeObserver(() => {
      const height = Math.ceil(root.getBoundingClientRect().height);
      if (height) void client.request('view.set_content_height', { height }).catch(console.error);
    }).observe(root);
  }
  createRoot(root).render(
    <MiloaProvider client={client}>
      {settings ? <Settings client={client} /> : <Inbox client={client} />}
    </MiloaProvider>,
  );
}

if (document.documentElement.hasAttribute('data-email')) {
  startEmailRenderer();
} else {
  void start().catch(() => {
    document.getElementById('root')!.textContent = 'Couldn’t connect to miloa.';
  });
}
