import type { Failure } from './miloa';

const guide = 'https://github.com/comnipl/miloa-email-inbox/blob/main/docs/worker-setup.md#check-status-and-stuck-mail';

function pauseCause({ stage, status, code }: Failure) {
  if (stage === 'config') {
    return 'INBOX_CONFIG, EMAIL_IDS, MILOA_WORKSPACE_ID, MILOA_TOKEN, or MILOA_API_URL is missing or invalid. '
      + 'Check those settings and fix the missing or invalid value.';
  }
  if (code === 'schema_mismatch') {
    return 'A field or option of the Email tag was deleted or changed, so the tag no longer matches EMAIL_IDS. '
      + 'Check the Email tag fields and EMAIL_IDS.';
  }
  // Uploads carry their own short-lived token, so their refusals say nothing about MILOA_TOKEN.
  if (stage !== 'put' && status === 401) {
    return 'miloa rejected MILOA_TOKEN, for example because it expired or was revoked. '
      + 'Issue a new token and replace it by running this in packages/worker:\npnpm exec wrangler secret put MILOA_TOKEN';
  }
  if (stage !== 'put' && (status === 403 || status === 404)) {
    return 'The token cannot reach something it needs, such as the Email tag or entries. '
      + 'Check the token\'s permissions and confirm that the Email tag still exists.';
  }
  return 'miloa refused the request for a reason that needs a person to look at it. '
    + 'Check the code in the technical details below.';
}

function describe(error: Failure, id?: number) {
  if (error.kind === 'pause' || id === undefined) {
    return {
      subject: 'miloa email import paused',
      paragraphs: [
        'Email import into miloa is paused. New mail is still received and stored in R2. It waits in the queue.',
        pauseCause(error),
        'The Worker tries again every 15 minutes and imports waiting mail automatically once the cause is fixed.',
      ],
    };
  }
  if (error.kind === 'reject') {
    const missing = error.code === 'raw_missing';
    return {
      subject: `miloa email import failed: message ${id}`,
      paragraphs: [
        `Message ${id} could not be imported or re-imported into miloa. `
          + (missing ? 'Its original was not found in R2.' : 'Its original stays in R2.'),
        'The Worker will not try it again by itself. '
          + (missing ? 'It can be imported only if the original is restored.'
            : `After fixing the cause, send POST /retry?id=${id} to requeue it.`),
        'This failure does not stop other mail. Alerts are sent at most once an hour, so check GET /status for other failures.',
      ],
    };
  }
  if (error.kind === 'wait') {
    return {
      subject: 'miloa email import waiting',
      paragraphs: [
        'miloa is overloaded or asked the Worker to slow down, and this has happened repeatedly. '
          + 'New mail is still received and stored in R2. It waits in the queue.',
        'Import resumes automatically after the wait. You do not need to do anything unless this continues.',
      ],
    };
  }
  return {
    subject: `miloa email import retrying: message ${id}`,
    paragraphs: [
      `Message ${id} has failed to import into miloa 8 times in a row, for example because miloa was unreachable or `
        + 'returned server errors. Its original stays in R2.',
      'The Worker keeps retrying it, up to an hour apart. You do not need to do anything unless this continues.',
    ],
  };
}

export function alertMail(error: Failure, id?: number) {
  const { subject, paragraphs } = describe(error, id);
  return { subject, text: [...paragraphs, `Technical details:\n${error.report(id)}`, `Guide:\n${guide}`].join('\n\n') };
}
