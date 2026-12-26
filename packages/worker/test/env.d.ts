import type { Inbox as RealInbox } from '../src';

declare global {
  namespace Cloudflare {
    interface Env {
      RAW: R2Bucket;
      INBOX: DurableObjectNamespace<RealInbox>;
    }
  }
}
