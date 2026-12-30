# Import historical email

Use `pnpm import-mail` to preview Gmail Takeout or other `.mbox` files, or [start with Outlook](#import-from-outlook-microsoft-graph). Add `--apply` to upload eligible messages to the Worker. The Worker stores the originals in R2 and registers them in miloa. It uses the same duplicate checks and threads as live deliveries. See [Import historical email](worker-setup.md#import-historical-email) for the Worker API.

If you already imported a copy forwarded from Outlook to Gmail, the Worker counts the original as a duplicate when both resolve to the same `Account` and their `Message-ID`, `From` address and `Date` match. We verified this with synthetic mail and a local Worker. Forwarding or MIME conversion can change those headers.

## Before you start

- From the repository root, enter `nix develop` or use Node 24 and pnpm via Corepack. Run `pnpm install --frozen-lockfile`.
- Offline `.mbox` preview and `--outlook` preview without ledger checks need no Worker. Before you connect, [update the Worker](worker-setup.md#update-the-worker) to a version with the historical import endpoints and set its `ADMIN_TOKEN`.
- Keep mail archives and extracted files outside the repository. Git does not ignore `.mbox` files.
- **Real Google Takeout exports remain unverified.** Preview your files and check the dates, counts, labels and exclusions before you use `--apply`.
- **Live Microsoft Entra app registration, real device code sign-in, and real personal or work/school Outlook mailboxes remain unverified.** Always run a read-only preview first and verify the dates, counts, directions, and flags before you use `--apply`.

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
| `total`, `bytes` | Eligible message count and total normalized RFC 5322 byte size across all files, or `"unknown"` for a non-empty `--outlook` preview (raw MIME is not downloaded during preview). |
| `inbound`, `outbound` | Eligible counts by direction. |
| `sourceFlags` | Counts of `unread`, `starred` and `archived` in the source before the selected mode takes effect. |
| `existing` | Eligible messages already present in the Worker ledger (online preview only). |
| `from`, `to` | Earliest and latest times in UTC, omitted for an empty selection. For `.mbox`, the CLI uses the separator date, then the outermost `Received`, then `Date`. For `--outlook`, it uses Graph `receivedDateTime`. |
| `state` | Selected `--state` mode (`source`, `archived`, or `rules`). |

Before applying, confirm that `from`/`to`, `total`, `inbound`/`outbound`, `labels`, `excluded`, and `defaulted` look right, `invalid` is `0`, and `unrecognized` is `false`.

## Labels, states, and non-Gmail `.mbox` files

### State modes (`--state`)

| Mode | Inbound messages | Outbound messages |
| --- | --- | --- |
| `source` (default) | Preserves source `read`, `starred`, and `archived` flags. | Read and archived. Keeps the original star. |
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
| `spam` | `Spam`, `迷惑メール` | Excluded. |
| `trash` | `Trash`, `Bin`, `ゴミ箱` | Excluded. |
| `draft` | `Draft`, `Drafts`, `下書き` | Excluded. |
| `chat` | `Chat`, `Chats`, `チャット` | Excluded. |

The CLI ignores user labels. It skips messages larger than 25 MiB after normalization.

For other languages, repeat `--label KEY=NAME` with keys from the table. For example, use `--label inbox="Posteingang" --label sent="Gesendet"`. Each name can map to only one key. If a file contains Gmail labels and the CLI recognizes none, `--apply` stops. Check the mappings for **all** exclusion labels even when the CLI recognizes some names. Preview again after any change.

### Non-Gmail `.mbox` files and `--sent`

For messages without `X-Gmail-Labels`, the CLI defaults to inbound, archived and unstarred. It checks `Status` for `R`, then checks bit `0x0001` of a four-digit hexadecimal `X-Mozilla-Status` if `Status` is absent. With no usable status, it marks the message as read and increments `defaulted`.

For a sent-only export, pass `--sent` to treat every message in all input files as outbound. Run this command separately from the one for incoming mail.

## Import from Outlook (Microsoft Graph)

Use `--outlook` to preview and import mail from an Outlook or Exchange Online mailbox through Microsoft Graph instead of `.mbox` files. `--outlook` cannot be combined with `--sent`, `--label`, or file arguments.

### Register your own Microsoft Entra app

Register your own app. The CLI has no shared application ID. [Microsoft’s quickstart](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) requires an Azure account with an active subscription, a tenant and permission to register apps (such as the Application Developer role). Registration in an existing tenant without an active subscription remains unverified.

1. In the Microsoft Entra admin center, select your tenant. Open **Entra ID** > **App registrations** > **New registration** and name the app.
2. Choose the supported account types. For both personal and work or school accounts, select **Any Entra ID Tenant + Personal Microsoft accounts**. Leave **Redirect URI** empty and select **Register**.
3. Under **Authentication** > **Advanced settings**, set [Allow public client flows](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-registration) to **Yes** and save. Do not create a client secret.
4. Under **API permissions**, select **Add a permission** > **Microsoft Graph** > **Delegated permissions**. Include `Mail.Read` for folders and messages, `User.Read` to check the signed-in account and `offline_access` to renew access during long imports.
5. Copy the **Application (client) ID** from **Overview**.

If your organization restricts registration or consent, ask its administrator to register the public client or approve these delegated permissions. If that is not possible, [use Thunderbird](#export-selected-folders-with-thunderbird).

### Preview an Outlook mailbox (read-only)

Set `OUTLOOK_CLIENT_ID` to the application ID. `OUTLOOK_TENANT` defaults to `common`. Use `consumers` for personal accounts or `organizations` for work or school accounts. For a single-tenant registration, set the tenant ID or domain.

Leave `WORKER_URL` and `ADMIN_TOKEN` unset to preview without calling the Worker. [Set both](#check-for-existing-messages) to include `preview.existing` from `POST /import/check`.

```bash
export OUTLOOK_CLIENT_ID="<application-client-id>"
pnpm import-mail --outlook --mailbox inbox@example.com
```

1. The CLI starts the [OAuth 2.0 device authorization grant](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code) and prints a verification URL and user code to stderr. Open the URL in a browser on the same machine or another PC and sign in.
2. Access and refresh tokens are kept in memory only and never saved to disk. Each run requires signing in again. During a long run, the CLI renews expiring access tokens in memory using the refresh token ([OAuth 2.0 token refresh](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)).
3. The CLI calls [`GET /v1.0/me`](https://learn.microsoft.com/en-us/graph/api/user-get) and compares `mail` (falling back to `userPrincipalName` if `mail` is empty) against `--mailbox` without regard to case. If they do not match, it stops before calling the Worker.
4. Without `--apply`, the CLI makes no writes and prints one summary JSON line (no per-file lines). The CLI skips MIME downloads during preview and for keys already in the Worker ledger. `preview.bytes` is `"unknown"` for a nonempty selection and `0` for an empty selection.

`--state` (`source`, `archived`, or `rules`) works the same as for `.mbox`. With or without `--outlook`, `--status` queries only the Worker and requires neither `OUTLOOK_CLIENT_ID` nor Microsoft sign-in. Run it separately from `--apply`.

### Folders, states, and delta scanning

The CLI traverses visible folders and their children. It uses [well-known folder IDs](https://learn.microsoft.com/en-us/graph/api/resources/mailfolder) in every mailbox language. It skips `junkemail`, `deleteditems`, `drafts`, `outbox`, `conversationhistory`, `searchfolders` and their descendants. It also skips search folders and messages with `isDraft: true`.

| Source | Import |
| --- | --- |
| `sentitems` and its descendants | `Outbound`. All other included mail is `Inbound`. |
| Directly in `inbox` | `archived: false`. All other folders, including children of `inbox`, count as archived. |
| `isRead` | Source read state. [State modes](#state-modes---state) determine the final flags. |
| `flag.flagStatus` | Only `flagged` counts as starred. |
| `receivedDateTime` | Original receipt time. |

Every Graph request asks for [immutable IDs](https://learn.microsoft.com/en-us/graph/outlook-immutable-id). The CLI follows [delta pages](https://learn.microsoft.com/en-us/graph/api/message-delta) for each included folder, then checks each folder for changes once more. It merges partial updates into the message list in memory. If metadata is missing or a message disappeared from a folder, the CLI looks up the message by ID to check its current folder and state. [Graph can delay changes](https://learn.microsoft.com/en-us/graph/delta-query-overview). Rerun the command to pick up late arrivals and moves.

During `--apply`, the CLI checks the parent folder and draft status again before [downloading MIME](https://learn.microsoft.com/en-us/graph/api/message-get) for a new message. If either changed, it counts the message as failed and continues. Downloads over 25 MiB are skipped and counted in `upload.oversized`.

### Export selected folders with Thunderbird

1. Connect the mailbox in Thunderbird. Copy the messages you want into fresh local folders that use [mbox storage](https://source-docs.thunderbird.net/en/latest/backend/folder_storage.html). Keep sent mail separate. Omit junk, deleted items, drafts, outbox messages and chats.
2. Wait for the full messages to finish copying, then close Thunderbird. Copy each local folder’s message file outside the repository. The `.msf` file contains only metadata. A Maildir directory cannot be passed to this CLI.
3. Preview the files with the [mbox workflow](#2-preview-mbox-files-read-only) and check the counts. Run sent folders separately with `--sent`.

## 3. Upload with `--apply` and resume

Set both `WORKER_URL` and `ADMIN_TOKEN`. Add `--apply` to the command you used for the preview. For `.mbox`, keep the files unchanged throughout both passes.

```bash
# .mbox
pnpm import-mail /path/to/All-mail.mbox --mailbox inbox@example.com --apply

# Outlook (requires OUTLOOK_CLIENT_ID; optional OUTLOOK_TENANT)
pnpm import-mail --outlook --mailbox inbox@example.com --apply
```

1. For `.mbox`, the CLI scans and validates **every** input file first, printing per-file counts and the `preview` summary. If any file has `invalid > 0` or `unrecognized: true`, it stops with exit status `1` without sending any requests. For `--outlook`, it signs in, verifies `/me` against `--mailbox`, runs both delta passes, and prints the `preview` summary.
2. It processes messages in batches of up to 100 messages (for `.mbox`, also bounded by 25 MiB of raw bytes per batch), calls `POST /import/check` for each batch, skips keys already in the ledger (without downloading `/$value` for `--outlook`), and uploads each unregistered message one at a time via `POST /import`.

If interrupted, repeat the same command. The CLI keeps no local checkpoint. It skips messages already in the ledger without changing their state in miloa.

- For `.mbox`, the key includes the lowercase mailbox address and the SHA-256 hash of the normalized message. The CLI removes the separator, `X-Gmail-Labels` and `X-GM-THRID`, restores escaped `From ` lines and uses CRLF line endings. Changing only labels keeps the same key.
- For `--outlook`, the key hashes the lowercase mailbox address and the message's Graph immutable ID. Moving a message between folders in the same mailbox keeps the same key.

## 4. Check progress

- `upload` tracks this run. It reports `total`, `sent`, `existing`, `failed`, and (for `--outlook`, when non-zero) `oversized`. The CLI estimates `etaSeconds` from timed upload attempts. It excludes ledger hits from the measured speed.
- `registration` tracks all historical imports for this mailbox. The Worker processes live deliveries first. It reports `queued`, `done`, `duplicate` and `failed`. A non-null `importUntil` gives the earliest time imports can resume after a rate limit, in Unix milliseconds.

During `--apply`, the CLI refreshes the terminal in place or prints periodic lines when redirected. It samples `GET /status` at most once every 10 seconds. The last line can reuse a sample. Check `sampledAt` for its time in Unix milliseconds. Registration estimates appear only after two samples show progress and the queue still has work.

Once the upload finishes, you can close the CLI. The Worker continues to create entries in miloa. Run `--status` for a fresh snapshot (requires only `WORKER_URL` and `ADMIN_TOKEN`, with no Microsoft sign-in).

```bash
pnpm import-mail --mailbox inbox@example.com --status
```

```json
{"registration":{"queued":42,"done":78,"duplicate":0,"failed":0,"importUntil":null}}
```

Clear the environment variables when you finish.

```bash
unset ADMIN_TOKEN WORKER_URL OUTLOOK_CLIENT_ID OUTLOOK_TENANT
```

## Errors, retries, and recovery

- For network failures, 120-second timeouts, HTTP 429 and 5xx responses, the CLI retries Worker checks, uploads and standalone status requests up to three times. It honors `Retry-After` or waits 1, 2 and 4 seconds. Status requests stay at least 10 seconds apart.
- The CLI makes one [Microsoft Graph request](https://learn.microsoft.com/en-us/graph/throttling-limits) at a time with a 120-second timeout. On HTTP 429 or 503, the CLI retries up to three times using `Retry-After` or 1, 2 and 4 seconds. On HTTP 401, it refreshes the access token once. Persistent HTTP 401 or HTTP 403 stops the command so you can check permissions and consent before signing in again.
- If device code sign-in expires or is declined, rerun the command for a new code (for work or school accounts, check whether administrator consent is required). If `/me` (`mail`, or `userPrincipalName` when `mail` is empty) does not match `--mailbox`, verify the primary address and sign in again.
- If a progress sample fails during upload, `registration` becomes `null`. Uploads continue and the next sample respects `Retry-After`. HTTP 401 and 404 from the Worker always stop the command.
- For Worker HTTP 401, check `ADMIN_TOKEN`. For Worker HTTP 404, check `WORKER_URL`, the Worker version and whether the Worker has `ADMIN_TOKEN` set.
- For invalid `.mbox` input, check the file number and `firstInvalidLine`. Verify that you extracted a complete mbox file. If labels are unrecognized, add mappings before trying again.
- If a message fails to upload (or an Outlook message changes folder or draft state right before download), the CLI increments `upload.failed`, continues and exits with status 1. Repeat the command to retry the remaining messages.
- If `registration.failed` is positive, inspect `GET /status` and use `POST /retry` or `POST /retry?id=<id>` to requeue failed messages. See [Check status and stuck mail](worker-setup.md#check-status-and-stuck-mail).
