import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import { maxHeight, readLink, selectImages } from './protocol';
import type { EmailContent, EmailLink, EmailStatus } from './protocol';

export type { EmailContent, EmailLink, EmailStatus, InlineImage } from './protocol';
export { imageLimits } from './protocol';

interface Props extends EmailContent {
  externalImages?: boolean;
  onLink: (link: EmailLink) => void;
  onStatus?: (status: EmailStatus) => void;
}

const pluginScript = globalThis.document?.documentElement.hasAttribute('data-email')
  ? undefined : globalThis.document?.currentScript?.outerHTML;

export function HtmlEmail({ html, images, externalImages = true, onLink, onStatus }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const link = useEffectEvent(onLink);
  const status = useEffectEvent((value: EmailStatus) => onStatus?.(value));

  useLayoutEffect(() => {
    if (!pluginScript) {
      status('error');
      return;
    }

    const frame = document.createElement('iframe');
    frame.title = 'HTML email';
    frame.sandbox.add('allow-scripts');
    frame.style.cssText = 'display:block;border:0;width:100%;height:1px;background:white;color-scheme:light';
    const policy = externalImages ? '' : '<meta http-equiv="Content-Security-Policy" content="img-src data: blob:">';
    frame.srcdoc = `<!doctype html><html data-email><head>${policy}<meta charset="utf-8"></head><body>${pluginScript}</body></html>`;

    let phase: 'waiting' | 'sent' | 'ready' = 'waiting';
    const fail = () => {
      cleanup();
      status('error');
    };
    const receive = ({ source, data }: MessageEvent) => {
      if (!source || source !== frame.contentWindow || !data || typeof data !== 'object') return;
      if (phase === 'waiting') {
        if (data.type !== 'email:ready') return;
        phase = 'sent';
        try {
          source.postMessage({ type: 'email:render', html, images: selectImages(images) }, '*');
        } catch {
          fail();
        }
      } else if (data.type === 'email:height' && Number.isSafeInteger(data.height) && data.height > 0) {
        frame.style.height = Math.min(data.height, maxHeight) + 'px';
        if (phase === 'sent') {
          clearTimeout(timer);
          phase = 'ready';
          status('ready');
        }
      } else if (data.type === 'email:link' && phase === 'ready') {
        const target = readLink(data);
        if (target) link(target);
      } else if (data.type === 'email:error') {
        fail();
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      frame.remove();
    };

    status('loading');
    const timer = setTimeout(fail, 5000);
    window.addEventListener('message', receive);
    container.current!.append(frame);
    return cleanup;
  }, [html, images, externalImages]);

  return <div ref={container} />;
}
