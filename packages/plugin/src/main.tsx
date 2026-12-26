import { definePlugin } from '@comnipl/miloa-plugin-sdk/react';
import { startEmailRenderer } from './html-email/renderer';

if (document.documentElement.hasAttribute('data-email')) {
  startEmailRenderer();
} else {
  definePlugin({ View: () => null });
}
