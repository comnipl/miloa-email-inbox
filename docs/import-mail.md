# Import historical email

Use `pnpm import-mail` to preview one or more Gmail exports and upload eligible messages to the Worker. The Worker stores the originals in R2 and registers them in miloa. It uses the same duplicate checks and threads as live deliveries. See [Import historical email](worker-setup.md#import-historical-email) for the Worker API.

## Before you start

- From the repository root, enter `nix develop` or use Node 24 and pnpm via Corepack. Run `pnpm install --frozen-lockfile`.
- Offline preview needs no Worker. Before you connect, [update the Worker](worker-setup.md#update-the-worker) to a version with the historical import endpoints and set its `ADMIN_TOKEN`.
- Keep mail archives and extracted files outside the repository. Git does not ignore `.mbox` files.
- **Only Japanese Google Takeout exports have been verified.** Label names depend on the account language, and those exports contained no chats. Preview your files and check the dates, counts, labels and exclusions before you use `--apply`.

## 1. Export Gmail with Google Takeout

1. Open Google Takeout and select **Deselect all**.
2. Select **Mail**. To limit the export, choose **All Mail data included** and pick specific labels.
3. Proceed to the next step, choose a delivery method, archive format (`.zip` or `.tgz`), and maximum archive size. Large mailboxes may be split into multiple archives or `.mbox` files.
4. Create the export, download every archive once ready, and extract them to a directory outside this repository (for example, `~/takeout-mail/`).

## 2. Preview `.mbox` files (read-only)

Without `--apply`, the CLI makes no writes. Pass the address of the **source mailbox** as `--mailbox`. The Worker uses this address for account resolution and progress. The CLI includes it in each message key. Run separate commands for different mailboxes.

```bash
pnpm import-mail /path/to/All-mail.mbox /path/to/More-mail.mbox --mailbox inbox@example.com
```

### Check for existing messages

Leave both `WORKER_URL` and `ADMIN_TOKEN` unset for offline preview. To check the Worker ledger, set both variables. The CLI calls only `POST /import/check` and includes `preview.existing` in the summary. Setting just one variable causes an error.

In Bash, set the Worker origin and enter the admin token at the prompt. Keep credentials, query strings and fragments out of the URL.

```bash
export WORKER_URL="https://worker.example.com"
read -rsp "Worker admin token: " ADMIN_TOKEN && export ADMIN_TOKEN
echo
pnpm import-mail /path/to/All-mail.mbox --mailbox inbox@example.com
```

### Preview output

The CLI prints one JSON line per input file (in argument order), followed by one summary line. The JSON omits file paths, subjects, bodies, custom label names and the token.

```jsonl
{"file":1,"labels":["inbox","sent","unread","starred","spam","trash"],"labeled":true,"defaulted":0,"excluded":{"spam":2,"trash":1,"draft":0,"chat":0,"oversized":0},"invalid":0,"unrecognized":false}
{"preview":{"total":120,"bytes":5432100,"inbound":100,"outbound":20,"sourceFlags":{"unread":12,"starred":5,"archived":80},"existing":0,"from":"2024-01-01T00:00:00.000Z","to":"2025-01-02T03:04:05.000Z"},"state":"source"}
```

#### Per-file fields

| Field | Meaning |
| --- | --- |
| `file` | 1-based position of the file in the CLI arguments. |
| `labels` | Recognized system label keys seen in `X-Gmail-Labels` in this file. |
| `labeled` | `true` if at least one message in the file contained an `X-Gmail-Labels` header. |
| `defaulted` | Messages without `X-Gmail-Labels`, `Status`, or a valid `X-Mozilla-Status` header that defaulted to read. |
| `excluded` | Counts of skipped messages by reason, `spam`, `trash`, `draft`, `chat`, and `oversized` (over 25 MiB / 26,214,400 bytes after normalization). |
| `invalid` | Malformed records, including damaged boundaries, missing headers or no usable date. An empty file also counts as invalid. |
| `firstInvalidLine` | 1-based line number of the first invalid record in the file (present only when `invalid > 0`). |
| `unrecognized` | `true` when `labeled` is `true` and `labels` is empty. Preview prints a warning and `--apply` refuses to run. |

#### Summary fields

| Field | Meaning |
| --- | --- |
| `total`, `bytes` | Eligible message count and total normalized RFC 5322 byte size across all files. |
| `inbound`, `outbound` | Eligible counts by direction. |
| `sourceFlags` | Counts of `unread`, `starred` and `archived` in the source before the selected mode takes effect. |
| `existing` | Eligible messages already present in the Worker ledger (online preview only). |
| `from`, `to` | Earliest and latest times in UTC, omitted for an empty selection. The CLI uses the separator date, then the outermost `Received`, then `Date`. |
| `state` | Selected `--state` mode (`source`, `inbox`, `archived`, or `rules`). |

Before applying, confirm that `from`/`to`, `total`, `inbound`/`outbound`, `labels`, `excluded`, and `defaulted` look right, `invalid` is `0`, and `unrecognized` is `false`.

## Labels, states, and non-Gmail `.mbox` files

### State modes (`--state`)

| Mode | Inbound messages | Outbound messages |
| --- | --- | --- |
| `source` (default) | Preserves source `read`, `starred`, and `archived` flags. | Read and archived. Keeps the original star. |
| `inbox` | Read and not archived, even if archived in the source. Keeps the original star. | Read and archived. Keeps the original star. |
| `archived` | Read and archived. Keeps the original star. | Read and archived. Keeps the original star. |
| `rules` | Applies matching Worker `rules` actions (`read`, `star`, `archive`). | `read: true`, `archived: true`, `starred: false`. |

`addTag` rules in `INBOX_CONFIG` always apply to matching `Inbound` and `Outbound` messages in every mode.

### Gmail system labels and exclusions

The CLI decodes RFC 2047 words in `X-Gmail-Labels` and matches English and Japanese names without regard to case.

| Key | Built-in names | Effect |
| --- | --- | --- |
| `inbox` | `Inbox`, `受信トレイ` | Not archived (`archived: false`). |
| `sent` | `Sent`, `Sent Mail`, `送信済み`, `送信済みメール` | `Outbound` unless `inbox` is also present (messages with both `sent` and `inbox` are `Inbound`). |
| `unread` | `Unread`, `未読` | `read: false`. |
| `starred` | `Starred`, `スター付き` | `starred: true`. |
| `spam` | `Spam`, `スパム`, `迷惑メール` | Excluded. |
| `trash` | `Trash`, `Bin`, `ゴミ箱` | Excluded. |
| `draft` | `Draft`, `Drafts`, `下書き` | Excluded. |
| `chat` | `Chat`, `Chats`, `チャット` | Excluded. |

The CLI ignores user labels. It skips messages larger than 25 MiB after normalization.

For other languages, repeat `--label KEY=NAME` with keys from the table. For example, use `--label inbox="Posteingang" --label sent="Gesendet"`. Each name can map to only one key. If a file contains Gmail labels and the CLI recognizes none, `--apply` stops. Check the mappings for **all** exclusion labels even when the CLI recognizes some names. Preview again after any change.

### Non-Gmail `.mbox` files and `--sent`

For messages without `X-Gmail-Labels`, the CLI defaults to inbound, archived and unstarred. It checks `Status` for `R`, then checks bit `0x0001` of a four-digit hexadecimal `X-Mozilla-Status` if `Status` is absent. With no usable status, it marks the message as read and increments `defaulted`.

For a sent-only export, pass `--sent` to treat every message in all input files as outbound. Run this command separately from the one for incoming mail.

## 3. Upload with `--apply` and resume

Set both `WORKER_URL` and `ADMIN_TOKEN`. Add `--apply` to the command you used for the preview. Keep the files unchanged throughout both passes.

```bash
pnpm import-mail /path/to/All-mail.mbox --mailbox inbox@example.com --apply
```

1. The CLI scans and validates **every** input file first, printing per-file counts and the `preview` summary. If any file has `invalid > 0` or `unrecognized: true`, it stops with exit status `1` without sending any requests.
2. It reads the files in batches of up to 100 messages (also bounded by 25 MiB of raw bytes per batch), calls `POST /import/check` for each batch, skips keys already in the ledger, and uploads each unregistered message one at a time via `POST /import`.

If interrupted, repeat the same command. The CLI keeps no local checkpoint. It skips messages already in the ledger without changing their state in miloa.

The key includes the lowercase mailbox address and the SHA-256 hash of the normalized message. The CLI removes the separator, `X-Gmail-Labels` and `X-GM-THRID`, restores escaped `From ` lines and uses CRLF line endings. Changing only labels keeps the same key.

## 4. Check progress

- `upload` tracks this run. It reports `total`, `sent`, `existing` and `failed`. The CLI estimates `etaSeconds` from timed upload attempts. It excludes ledger hits from the measured speed.
- `registration` tracks all historical imports for this mailbox. The Worker processes live deliveries first. It reports `queued`, `done`, `duplicate` and `failed`. A non-null `importUntil` gives the earliest time imports can resume after a rate limit, in Unix milliseconds.

During `--apply`, the CLI refreshes the terminal in place or prints periodic lines when redirected. It samples `GET /status` at most once every 10 seconds. The last line can reuse a sample. Check `sampledAt` for its time in Unix milliseconds. Registration estimates appear only after two samples show progress and the queue still has work.

Once the upload finishes, you can close the CLI. The Worker continues to create entries in miloa. Run `--status` for a fresh snapshot.

```bash
pnpm import-mail --mailbox inbox@example.com --status
```

```json
{"registration":{"queued":42,"done":78,"duplicate":0,"failed":0,"importUntil":null}}
```

Clear the token and URL when you finish.

```bash
unset ADMIN_TOKEN WORKER_URL
```

## Errors, retries, and recovery

- For network failures, 120-second timeouts, HTTP 429 and 5xx responses, the CLI retries checks, uploads and standalone status requests up to three times. It honors `Retry-After` or waits 1, 2 and 4 seconds. Status requests stay at least 10 seconds apart.
- If a progress sample fails during upload, `registration` becomes `null`. Uploads continue and the next sample respects `Retry-After`. HTTP 401 and 404 always stop the command.
- For HTTP 401, check `ADMIN_TOKEN`. For HTTP 404, check `WORKER_URL`, the Worker version and whether the Worker has `ADMIN_TOKEN` set.
- For invalid input, check the file number and `firstInvalidLine`. Verify that you extracted a complete mbox file. If labels are unrecognized, add mappings before trying again.
- If a message fails to upload, the CLI increments `upload.failed`, continues and exits with status 1. Repeat the command to retry the remaining messages.
- If `registration.failed` is positive, inspect `GET /status` and use `POST /retry` or `POST /retry?id=<id>` to requeue failed messages. See [Check status and stuck mail](worker-setup.md#check-status-and-stuck-mail).
