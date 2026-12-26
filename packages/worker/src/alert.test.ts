import { expect, test } from 'vitest';
import { alertMail } from './alert';
import { Failure } from './miloa';

test.each([
  [new Failure('config', 'pause', 'invalid_config'), 'INBOX_CONFIG'],
  [new Failure('schema', 'pause', 'unauthorized', 401), 'secret put MILOA_TOKEN'],
  [new Failure('schema', 'pause', 'not_found', 404), 'permissions'],
  [new Failure('create', 'pause', 'forbidden', 403), 'permissions'],
  [new Failure('schema', 'pause', 'schema_mismatch'), 'no longer matches EMAIL_IDS'],
  [new Failure('create', 'pause', 'missing_required', 400), 'needs a person'],
])('a pause explains its cause (%#)', (error, cause) => {
  const { subject, text } = alertMail(error, 3);
  expect(subject).toBe('miloa email import paused');
  expect(text).toContain('New mail is still received and stored in R2.');
  expect(text).toContain(cause);
  expect(text).toContain('every 15 minutes');
  expect(text).toContain(error.report(3));
});

test('a rejected message says how to requeue it and does not claim a missing original is stored', () => {
  const { subject, text } = alertMail(new Failure('create', 'reject', 'too_large', 413), 3);
  expect(subject).toBe('miloa email import failed: message 3');
  expect(text).toContain('Its original stays in R2.');
  expect(text).toContain('POST /retry?id=3');
  expect(alertMail(new Failure('raw', 'reject', 'raw_missing'), 3).text).not.toContain('stays in R2');
});

test('repeated failures say that the Worker keeps retrying', () => {
  const { subject, text } = alertMail(new Failure('create', 'retry', 'http_error', 500), 3);
  expect(subject).toBe('miloa email import retrying: message 3');
  expect(text).toContain('keeps retrying');
});
