import type { PluginClient } from '@comnipl/miloa-plugin-sdk';
import { useMiloa, useTags, useWatch } from '@comnipl/miloa-plugin-sdk/react';
import { parseEmailIds, type EmailIds } from '@inbox/schema';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { emailBinding } from './binding';
import { summarize } from './list';
import { Mailbox } from './mailbox';
import type { Query, Thread } from './search';

export type { Change, Target } from './changes';
export type { Mail, Problem, Query, Thread } from './search';
export type { Mailbox };

export function useEmailBinding(client: PluginClient, selectedTagId?: string) {
  const { config, mode } = useMiloa();
  const { tags, error, loading, refetch } = useTags();
  const [draftError, setDraftError] = useState<unknown>(null);
  const binding = useMemo(() => {
    if (loading || (error && !tags.length)) return { ids: undefined, draft: undefined, error };
    try {
      return { ...emailBinding(tags, config, selectedTagId), error: null };
    } catch (error) {
      return { ids: undefined, draft: undefined, error };
    }
  }, [config, tags, loading, error, selectedTagId]);
  useEffect(() => {
    setDraftError(null);
    if (mode !== 'settings' || !binding.draft) return;
    let active = true;
    client.request('view.set_draft_config', { config: binding.draft }).catch(error => {
      if (active) setDraftError(error);
    });
    return () => { active = false; };
  }, [binding, client, mode]);
  const key = JSON.stringify(binding.ids);
  const ids = useMemo(() => key === undefined ? undefined : parseEmailIds(JSON.parse(key)), [key]);
  return { ids, tags, loading, error: binding.error ?? error ?? draftError, refetch };
}

export function useMailbox(client: PluginClient, ids: EmailIds) {
  const { baseFilter } = useMiloa();
  const box = useMemo(() => new Mailbox({
    ids, baseFilter,
    search: params => client.request('entries.search', params),
    count: async params => (await client.request('entries.counts', params)).total,
    update: (id, update) => client.request('entries.update', { id, update }),
    remove: id => client.request('entries.delete', { id }),
  }), [client, ids, baseFilter]);
  const watch = useWatch({ tag_ids: [ids.tagId] }, box.refresh);
  return { mailbox: watch.status === 'registered' ? box : null, watch };
}

export function useMailList(box: Mailbox, query: Query = {}) {
  const { account, folder, mode, text, in: target } = query;
  const view = useMemo(() => box.list({ account, folder, mode, text, in: target }),
    [box, account, folder, mode, text, target]);
  const { data, ...state } = useSyncExternalStore(view.subscribe, view.snapshot);
  const rows = useMemo(() => data?.batches.flatMap(batch =>
    batch.rows.map(row => ({
      key: row.key, thread: row.thread, latest: row.latest, ...summarize(row),
    }))) ?? [], [data]);
  return {
    ...state, rows, problems: data?.batches.flatMap(batch => batch.problems) ?? [],
    hasMore: data?.cursor != null, hasEarlier: !!data?.hasEarlier,
    loadMore: view.more, refresh: view.refresh, first: view.first,
  };
}

export function useMailThread(box: Mailbox, { account, threadId }: Thread) {
  const view = useMemo(() => box.thread({ account, threadId }), [box, account, threadId]);
  return { ...useSyncExternalStore(view.subscribe, view.snapshot), refresh: view.refresh };
}

export function useUnreadCount(box: Mailbox, account?: string) {
  const view = useMemo(() => box.unread(account), [box, account]);
  return { ...useSyncExternalStore(view.subscribe, view.snapshot), refresh: view.refresh };
}
