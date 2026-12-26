import { expect, test } from 'vitest';
import { alertMail } from '../src/alert';
import { Failure } from '../src/miloa';

test.each([
  [new Failure('config', 'pause', 'invalid_config'), 'INBOX_CONFIG'],
  [new Failure('schema', 'pause', 'unauthorized', 401), 'secret put MILOA_TOKEN'],
  [new Failure('schema', 'pause', 'not_found', 404), 'permissions'],
  [new Failure('create', 'pause', 'forbidden', 403), 'permissions'],
  [new Failure('schema', 'pause', 'schema_mismatch'), 'no longer matches EMAIL_IDS'],
  [new Failure('create', 'pause', 'missing_required', 400), 'needs a person'],
  [new Failure('put', 'pause', 'unauthorized', 401), 'needs a person'],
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
  const missing = alertMail(new Failure('raw', 'reject', 'raw_missing'), 3).text;
  expect(missing).not.toContain('stays in R2');
  expect(missing).not.toContain('POST /retry');
});

test('repeated failures say that the Worker keeps retrying', () => {
  const { subject, text } = alertMail(new Failure('create', 'retry', 'http_error', 500), 3);
  expect(subject).toBe('miloa email import retrying: message 3');
  expect(text).toContain('keeps retrying');
});

test('a repeated wait describes the whole queue instead of one message', () => {
  const { subject, text } = alertMail(new Failure('create', 'wait', 'rate_limited', 429), 3);
  expect(subject).toBe('miloa email import waiting');
  expect(text).toContain('resumes automatically');
  expect(text).not.toContain('an hour apart');
});
