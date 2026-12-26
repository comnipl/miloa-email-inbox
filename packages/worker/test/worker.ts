import { env } from 'cloudflare:workers';
import { Inbox as RealInbox, type Env } from '../src';
export { default } from '../src';

export const settings: Env = {
  RAW: env.RAW, INBOX: env.INBOX, MILOA_API_URL: 'https://api.test',
  MILOA_WORKSPACE_ID: '00000000000000000000000001', MILOA_TOKEN: 'private-token', INBOX_CONFIG: {}, EMAIL_IDS: {},
};

export class Inbox extends RealInbox {
  constructor(ctx: DurableObjectState) {
    super(ctx, settings);
  }
}
