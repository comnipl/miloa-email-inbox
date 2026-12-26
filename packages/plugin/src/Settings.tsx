import type { PluginClient } from '@comnipl/miloa-plugin-sdk';
import { useMiloa } from '@comnipl/miloa-plugin-sdk/react';
import { emailTag, parseEmailIds } from '@inbox/schema';
import { useState } from 'react';
import { useEmailBinding, type Preferences } from './data';
import { Icon } from './ui';

export function preferences(config: unknown): Preferences {
  const values = config && typeof config === 'object' ? config : {};
  return {
    mode: 'mode' in values && values.mode === 'messages' ? 'messages' : 'threads',
    externalImages: !('externalImages' in values) || values.externalImages !== false,
  };
}

function savedIds(config: unknown) {
  try {
    if (config && typeof config === 'object' && 'emailIds' in config) return parseEmailIds(config.emailIds);
  } catch {
    return;
  }
}

export function Settings({ client }: { client: PluginClient }) {
  const { config } = useMiloa();
  const [options, setOptions] = useState(() => preferences(config));
  const [selected, setSelected] = useState<string>();
  const saved = savedIds(config);
  const { ids, tags, error, loading } = useEmailBinding(client, selected, options);
  const choices = tags.filter(tag => tag.kind === 'tag');
  const current = choices.find(t => t.id === (selected ?? saved?.tagId ?? ids?.tagId))
    ?? (!saved && !selected && choices.filter(t => t.name === 'Email').length === 1
      ? choices.find(t => t.name === 'Email') : undefined);
  const missing = Object.entries(emailTag.fields).filter(([key, spec]) =>
    !current?.fields.some(field => !selected && saved
      ? field.field_id === saved.fields[key as keyof typeof saved.fields] : field.name === spec.name),
  ).map(([, spec]) => spec.name);
  const problem = !current ? 'Choose an Email tag you can read.'
    : missing.length ? `This tag is missing ${missing.length} field${missing.length === 1 ? '' : 's'}: ${new Intl.ListFormat('en').format(missing)}. Add them to the tag, or choose another tag.`
    : !ids ? 'Check the field types and variants on this tag.' : 'Couldn’t save these settings.';
  return <section className="settings">
    <small>Email Inbox Settings</small>
    <div>
      <label htmlFor="tag">Email tag</label>
      <select id="tag" value={current?.id ?? ''} onChange={e => setSelected(e.target.value === saved?.tagId ? undefined : e.target.value)}>
        <option value="" disabled>Choose a tag</option>
        {choices.map(t => <option key={t.id} value={t.id}># {t.name}</option>)}
      </select>
      {!loading && <small role="status"><Icon name={error ? 'alert' : 'check'} size={14} />
        {error ? problem : `All ${Object.keys(emailTag.fields).length} fields found. You can rename them later without breaking this view.`}
      </small>}
    </div>
    <div>Default list
      <div className="segmented">{(['threads', 'messages'] as const).map(mode =>
        <button key={mode} aria-pressed={options.mode === mode} onClick={() => setOptions({ ...options, mode })}>
          {mode === 'threads' ? 'Threads' : 'Messages'}
        </button>)}</div>
    </div>
    <div>
      <button role="switch" aria-checked={options.externalImages}
        onClick={() => setOptions({ ...options, externalImages: !options.externalImages })}>
        Show external images<span />
      </button>
      <small>Senders may be able to tell when you open an email.</small>
    </div>
  </section>;
}
