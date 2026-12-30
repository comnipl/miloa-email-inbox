# Worker Setup

This guide explains how to deploy the `miloa-email-inbox` Cloudflare Email Worker on your own Cloudflare account and connect it to a miloa workspace.

No mail is routed to the Worker until [Step 6](#6-enable-email-routing). Complete the earlier steps in order first.

## What you need

- A Cloudflare account with a domain that uses Cloudflare DNS (required for Email Routing; see [Cloudflare Email Routing: Get started](https://developers.cloudflare.com/email-service/get-started/route-emails/)).
- A Workers Paid plan (recommended). The Workers Free plan allows 10 ms of CPU time per HTTP request ([Cloudflare Workers limits: CPU time](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)), and Cloudflare warns that complex email handlers can exceed Free limits ([Cloudflare Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/)). A Worker deployed on the Free plan does not automatically receive the Paid CPU default; deploy again after upgrading.
- An R2 subscription. Activate it once through the checkout flow in the Cloudflare dashboard under **Storage & databases > R2 > Overview** ([Cloudflare R2: Get started](https://developers.cloudflare.com/r2/get-started/)). R2 includes a free monthly allowance of 10 GB ([Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)).
- A miloa workspace where you have permission to create tags and issue access tokens.
- This repository, with Node 24 and pnpm via Corepack (or `nix develop`). Install dependencies from the repository root:

  ```bash
  pnpm install --frozen-lockfile
  ```

## How the domain choice affects existing mail

Read this section before touching Cloudflare Email Routing.

- Use a dedicated domain that receives no mail today so existing mailboxes are unaffected.
- Onboarding a domain to Cloudflare Email Routing makes Cloudflare the mail receiver for the entire domain by adding MX, SPF TXT, and DKIM TXT records to the root domain. DNS changes usually take 5 to 15 minutes and can take up to 24 hours ([Cloudflare Email Routing: Get started](https://developers.cloudflare.com/email-service/get-started/route-emails/)).
- If the domain already has another provider's MX records, onboarding fails with error 2008. Moving the domain requires deleting those MX records; once replaced, new mail for every address on the domain goes to Cloudflare instead of the previous mailbox ([Move to Email Routing from another provider](https://developers.cloudflare.com/email-service/configuration/domains/#move-to-email-routing-from-another-provider)).
- Once MX records point to Cloudflare, mail sent to an address with no matching routing rule is rejected with "Address does not exist", and the sending server does not retry. Create routing rules immediately ([Move to Email Routing from another provider](https://developers.cloudflare.com/email-service/configuration/domains/#move-to-email-routing-from-another-provider)).
- If the domain already has an SPF TXT record, merge it instead of creating a second one: keep existing `include:` entries and add `include:_spf.mx.cloudflare.net`. Keep only one SPF record ([Move to Email Routing from another provider](https://developers.cloudflare.com/email-service/configuration/domains/#move-to-email-routing-from-another-provider)).
- Forwarding mail from an existing mailbox (such as Gmail) to a routed address on your dedicated domain does not change the source mailbox's MX records.
- To route a subdomain (for example, `inbox.example.com`), add it under **Email Routing > select apex domain > Settings > Subdomains**. Subdomain routing rules must use literal addresses; catch-all rules work only on the apex domain ([Cloudflare Email Routing: Subdomains](https://developers.cloudflare.com/email-service/configuration/subdomains/)).
- It is not confirmed whether a subdomain can receive mail through Email Routing while the apex domain's MX records remain with another provider. Cloudflare documentation does not state this; do not rely on it.

## Setup

### 1. Create the Email tag

1. In miloa, open **Settings > Access tokens** and issue a temporary setup token:
   - In a workspace without roles (the form shows **Entry access**): choose matcher **All entries**, and in the **Tags** row allow read and write. Leave all other permissions unset.
   - In a workspace with roles (the form shows **Roles** and **Access mode**): choose Token type **Personal**, Roles **Full**, and Access mode **Read & write**. Your own permissions must allow creating tags.
   - Set **Expires** to **30 days** (the shortest choice; available choices are 30 days, 90 days (default), 1 year, and No expiry).

2. From the repository root, create the `Email` tag and save its ID mapping to `email-ids.json`:

   ```bash
   export MILOA_WORKSPACE_ID=...
   read -rs MILOA_SETUP_TOKEN && export MILOA_SETUP_TOKEN
   pnpm --silent setup-tag > email-ids.json
   unset MILOA_SETUP_TOKEN
   ```

   - `MILOA_WORKSPACE_ID` is the 26-character ID after `/w/` in your miloa app URL.
   - The default API URL is `https://api.miloa.io`. Set `MILOA_API_URL` to override it.
   - Running `setup-tag` again with no file argument matches fields, `Inline Assets` subfields, and `Direction` variants by name, even when `MILOA_TAG_ID` selects the tag. It produces the same output and makes no changes once all 22 fields exist. If an existing `Email` tag is missing fields, `setup-tag` adds them (inserting `Subject` right before `From Address` if absent, and appending other missing fields such as `Text Body`) and keeps the existing title template setting (unset or custom). If you renamed fields or variants, restore their original names before running `setup-tag` without a file argument.
   - Passing a saved current mapping file (`pnpm setup-tag email-ids.json`) verifies the tag by ID without making write requests. It cannot upgrade an older mapping.
   - If multiple tags are named `Email`, the script stops; set `MILOA_TAG_ID` to choose one.

3. Revoke the setup token in miloa.

When creating a new `Email` tag, `setup-tag` defines all 22 fields and places `Subject` before `From Address` as the canonical subject field. It also sets the tag's title template to derive entry titles from `Subject`, so editing `Subject` updates the title automatically. On import, the Worker writes the parsed subject to both `Subject` and the entry's manual title. If the subject is missing or empty, it uses `(No Subject)`. Values longer than 4 KiB of UTF-8 are truncated, which records `Import Warnings` and attempts to attach the original in `Raw EML`. When a title template is configured, it takes precedence over the manual title. Without a template, the manual title is used as the entry title.

The Worker stores plain text (including text extracted from HTML emails when no non-empty plain-text part exists) as `body.txt` (`text/plain; charset=utf-8`) in the optional `Text Body` (`textBody`) file field, which counts toward the 256-file limit per entry. When the message has no text, no `Text Body` file is created. `Text Body` replaces NUL bytes with U+FFFD without Markdown escaping or `U+200B` insertion and is truncated to 64 KiB of UTF-8 (appending `\n\n… (Message truncated)` when truncated); `Snippet` remains a 1 KiB excerpt. Truncating `Text Body` or `Snippet` alone does not add `Import Warnings` or attach `Raw EML`, whereas omitting `Text Body` due to the upload size limit records a warning and triggers an attempt to attach the original. The Worker creates each entry with an empty entry body (`""`) and never writes to the entry body afterward, leaving it free for your own notes.

Renaming the `Email` tag or its fields later is safe because the Worker uses IDs. Deleting a field or changing a field's type pauses ingestion until fixed.

### 2. Issue the Worker token

Issue a separate, least-privilege token limited to the `Email` tag. Choose a workspace/bot token type so it survives the issuer leaving the workspace.

- In a workspace without roles:
  1. Open **Settings > Access tokens**.
  2. Choose Token type **Workspace** (owner only; otherwise choose **Personal**).
  3. Set matcher to **Any of these tags** = `Email`.
  4. Grant **Entries** read and write, **Tags** read, and **Files** read and write.
  5. If you plan to use any `addTag` rules in your configuration, add those tags to the same tag list.

- In a workspace with roles:
  1. Open **Settings > Roles** and create a workspace role with every permission turned off.
  2. Open the `Email` tag's settings, go to the **Permissions** tab, and for that role set **Tags**: **Read** and **Edit field values** to **Allow**, and **Entries**: **Read**, **Edit title & body**, and **Manage** to **Allow**. (**Manage** is needed only for the `archive` action.)
  3. If you plan to use any `addTag` rules, grant the role **Read** and **Edit field values** on each target tag as well.
  4. Open **Settings > Access tokens**, choose Token type **Workspace Bot**, select only this role (remove `@workspace`), and set Access mode to **Read & write**.

Choose an expiry period you will track. When the token expires, miloa returns HTTP 401, ingestion pauses, and incoming mail waits in R2 and the queue until you replace the token.

Copy the token immediately; miloa shows it once.

### 3. Write the configuration

1. Copy the example config file (both `packages/worker/config.json` and `email-ids.json` are git-ignored):

   ```bash
   cp packages/worker/config.example.json packages/worker/config.json
   ```

2. Edit `packages/worker/config.json` for your accounts and rules. See [Configuration reference](#configuration-reference).

3. Validate the configuration from the repository root:

   ```bash
   pnpm exec tsx -e 'import { readFileSync } from "node:fs"; import { parseWorkerConfig } from "@inbox/schema"; parseWorkerConfig(JSON.parse(readFileSync("packages/worker/config.json", "utf8"))); console.log("config OK")'
   ```

4. Check the configuration file size:

   ```bash
   wc -c packages/worker/config.json
   ```

   Each Cloudflare Worker variable or secret is limited to 5 KB ([Cloudflare Workers limits: Environment variables](https://developers.cloudflare.com/workers/platform/limits/#environment-variables)). `email-ids.json` is about 1.3 KB. Roughly 28 single-condition rules fit in minified JSON (estimate).

### 4. Deploy with no mail routed

No mail is routed to the Worker during this step.

1. Move into the Worker package directory:

   ```bash
   cd packages/worker
   ```

2. Authenticate Wrangler and create an R2 bucket for raw messages:

   ```bash
   pnpm exec wrangler login
   pnpm exec wrangler r2 bucket create my-inbox-raw
   ```

   If Wrangler offers to add the bucket to your configuration, decline; the binding already exists.

3. Edit `packages/worker/wrangler.jsonc` and replace `replace-with-raw-bucket` in `bucket_name` with your bucket name (`my-inbox-raw`).

4. Generate a random admin token and save it in your password manager. The commands in this guide read it from `$ADMIN_TOKEN`:

   ```bash
   export ADMIN_TOKEN=$(openssl rand -hex 32)
   ```

5. Deploy the Worker and upload the secrets:

   ```bash
   pnpm exec wrangler deploy
   pnpm exec wrangler secret put MILOA_WORKSPACE_ID
   pnpm exec wrangler secret put MILOA_TOKEN
   pnpm exec wrangler secret put INBOX_CONFIG < config.json
   pnpm exec wrangler secret put EMAIL_IDS < ../../email-ids.json
   printf %s "$ADMIN_TOKEN" | pnpm exec wrangler secret put ADMIN_TOKEN
   ```

   - If you overrode `MILOA_API_URL` in Step 1, also set `MILOA_API_URL` with `pnpm exec wrangler secret put MILOA_API_URL`.
   - Each `wrangler secret put` deploys immediately.
   - Store these values as secrets, not dashboard plain-text variables: `wrangler deploy` deletes plain-text variables that are not in `wrangler.jsonc`, and never deletes secrets ([Cloudflare Workers: Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)).

6. Check the `workers.dev` URL printed by `wrangler deploy`:

   ```bash
   curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker-url>/status
   ```

   Expected output:

   ```json
   {"gate":null,"counts":{"queued":0,"done":0,"duplicate":0,"failed":0},"messages":[],"imports":[],"importUntil":null}
   ```

   Without `ADMIN_TOKEN` set, `/status`, `/retry`, `/reimport`, `/import/check`, and `/import` return 404. A wrong token returns 401. The Worker checks `MILOA_TOKEN` and `INBOX_CONFIG` when it processes a message.

### 5. Set up fallback forwarding and alerts

Fallback forwarding is recommended for the first few weeks. Both fallback forwarding and failure alerts require a verified destination address in Cloudflare.

1. Verify each destination address (this can be done before onboarding a domain; see [Cloudflare Email Routing: Destination addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/)):
   1. Open **Compute > Email Service > Email Routing > Destination Addresses** in the Cloudflare dashboard.
   2. Submit the destination address.
   3. Open the email from Cloudflare and select **Verify email address**.

2. Review the optional secrets before setting them:
   - `FALLBACK_FORWARD_TO`: attempts to forward a copy once on direct deliveries (messages whose SMTP envelope recipient is not listed in `forwardingRecipients`), adding the `X-Miloa-Inbox-Copy: 1` header. When `forwardingRecipients` is omitted or empty, every delivery without `X-Miloa-Inbox-Copy` is treated as direct.
     - Copies are skipped when the SMTP envelope recipient is in `forwardingRecipients` or when the incoming message already carries `X-Miloa-Inbox-Copy` (the header still stops a copy even if `forwardingRecipients` is misconfigured, as long as intermediate relays preserve it).
     - You may point `FALLBACK_FORWARD_TO` to a mailbox that forwards back to this Worker (such as a forwarding Gmail account) only if the return address on this Worker is listed in `forwardingRecipients`. If that return address is omitted and an intermediate provider strips `X-Miloa-Inbox-Copy`, loop prevention cannot be guaranteed. A sender who includes `X-Miloa-Inbox-Copy` on an incoming message also suppresses the fallback copy.
     - If `INBOX_CONFIG` is unreadable or invalid, the Worker skips sending the fallback copy (logging `invalid_config`), still stores the raw `.eml` in R2 and registers it in the queue, and pauses ingestion until fixed. A retry does not send the skipped copy.
     - When `INBOX_CONFIG` is valid, the Worker still attempts the fallback copy even if storing in R2 or registering in the queue fails. If storing fails and the sender retries, the fallback mailbox can receive the message twice. A failed forward is logged as `forward_failed` and does not fail message ingestion.
   - `ALERT_FROM` and `ALERT_TO`: sends an email when ingestion pauses or a message fails (at most one alert per hour). `packages/worker/wrangler.jsonc` already defines the `ALERT_EMAIL` binding. Set `ALERT_FROM` to an address on a domain onboarded to Email Service (Email Routing alone is enough when `ALERT_TO` is a verified destination address; see [Cloudflare Email Service limits: Verified destination addresses](https://developers.cloudflare.com/email-service/platform/limits/#verified-destination-addresses)). Set `ALERT_TO` to a verified destination address outside this inbox so alerts do not wait in a paused queue.
     - An individual historical import failure does not trigger an alert. A global pause during an import still does.

3. From `packages/worker`, set each secret you want to enable:

   ```bash
   pnpm exec wrangler secret put NAME
   ```

### 6. Enable Email Routing

**Mail delivery change:** Re-read [How the domain choice affects existing mail](#how-the-domain-choice-affects-existing-mail) before proceeding. Completing **Onboard Domain** writes Cloudflare MX, SPF TXT, and DKIM TXT records on the domain (if another provider's MX records exist, you must delete them first to avoid error 2008). Once DNS propagates (usually 5 to 15 minutes, up to 24 hours), all incoming mail for every address on that domain is delivered to Cloudflare instead of any previous provider, and mail to any address without a matching routing rule is rejected with "Address does not exist" without sender retries.

1. In the Cloudflare dashboard, open **Compute > Email Service > Email Routing > Onboard Domain**.
2. Choose your domain, review the DNS records, and select **Done**.
3. Immediately select your domain and open **Routing Rules > Create routing rule** ([Cloudflare Email Routing: Email Routing addresses](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/)).
4. Set **Email pattern** to the local part and domain.
5. Set **Action** to **Send to a Worker** and **Worker** to `miloa-email-inbox`.
6. Select **Save**.
7. For `*@example.com` account rules, enable the **Catch-all** rule (apex domain only) with **Action** set to **Send to a Worker** and **Worker** set to `miloa-email-inbox`.
8. For `user+detail` addresses, enable subaddressing under **Settings** ([Cloudflare Email Routing: Email Routing addresses](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/)).

### 7. Test direct delivery

1. Send a test email from another email account to the address you routed in Step 6.
2. Confirm that an entry with the `Email` tag appears in miloa.
3. Check `/status` and confirm `counts.done` increased by 1:

   ```bash
   curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker-url>/status
   ```

### 8. Forward from Gmail (optional)

Do this only after Step 7 works, because Gmail sends a confirmation message to the forwarding address and you must open it as an entry in miloa.

**Mail delivery effect:** Enabling Gmail forwarding sends a copy of incoming non-spam mail to your routed address as soon as you save settings. It does not change Gmail's MX records; keeping **Keep Gmail's copy in the Inbox** leaves existing mail delivery in Gmail unchanged.

Before enabling Gmail forwarding, list the routed address in [`forwardingRecipients`](#forwardingrecipients) if this Worker sends copies back to Gmail or if Gmail collects mail for several addresses. To move those addresses to the Worker later, follow [Switch from forwarding to direct delivery](#switch-from-forwarding-to-direct-delivery).

In Gmail on a computer ([Automatically forward Gmail messages to another account](https://support.google.com/mail/answer/10957)):

1. Open **Settings > See all settings > Forwarding and POP/IMAP**.
2. Select **Add a forwarding address**, enter your routed address (for example, `forward@inbox.example.com`), and select **Next**, **Proceed**, and **OK**.
3. Open the confirmation entry in miloa and follow its verification link.
4. Reload Gmail settings, choose **Forward a copy of incoming mail to**, keep **Keep Gmail's copy in the Inbox**, and select **Save Changes**.

Gmail does not forward messages classified as spam. For other mail providers, follow the same order: verify direct delivery first, then add and confirm forwarding.

## Configuration reference

`packages/worker/config.json` is validated by `parseWorkerConfig` (`packages/schema/src/config.ts`). Unknown keys are rejected.

### `accounts`

Required array with at least one account object:

| Field | Required | Description |
| --- | --- | --- |
| `name` | Yes | Non-empty string stored in the entry's `Account` field. |
| `address` | Yes | Your real email address for this account (no wildcards). |
| `recipients` | Yes | Non-empty array of recipient patterns: an exact address (`forward@inbox.example.com`), `*@domain` (`*@example.org`), or `*`. Each recipient pattern may appear only once across all accounts. |

Account selection normally uses the SMTP envelope recipient in this order:

1. Exact address
2. Address without `+detail`
3. `*@domain`
4. `*`

When the SMTP envelope recipient matches [`forwardingRecipients`](#forwardingrecipients), the Worker first tries to resolve the original address from forwarding headers and falls back to the SMTP envelope recipient if no forwarding candidate matches. If no account matches, the message is still imported with `Account` set to the lowercased SMTP envelope recipient and `Import Warnings` set to `"No account matched the recipient."`

### `forwardingRecipients`

Optional top-level array of literal email addresses (for example, `["inbox@example.com"]`) that receive forwarded mail from another mailbox.

- Matching against the SMTP envelope recipient is a trimmed, case-insensitive exact match only. Wildcards (`*`, `*@domain`) and `+detail` subaddressing are not expanded here.
- When `forwardingRecipients` is omitted or empty (`[]`), account selection uses only the SMTP envelope recipient, and `FALLBACK_FORWARD_TO` forwards copies on incoming mail as usual (unless `X-Miloa-Inbox-Copy` is already present).
- For deliveries to a listed forwarding recipient:
  - The Worker walks headers from outermost to innermost, looking for adjacent pairs where `X-Forwarded-To` is immediately followed by `X-Forwarded-For` (`source destination`, with optional angle brackets). Gmail renames an earlier hop's `X-Forwarded-For` to `X-X-Forwarded-For` when it forwards a message again, so the Worker accepts that name too. It continues while both `X-Forwarded-To` and the `X-Forwarded-For` destination match the current target (the SMTP envelope recipient on the outermost hop, then the previous hop's `source` on each inner hop) without stripping `+detail`.
  - Tracing stops at the first missing, non-adjacent, malformed, or mismatched hop (or an orphan `X-Forwarded-For`). In that case, headers inside the break are ignored and `Resent-From` is not used.
  - If tracing finishes without a break, the Worker considers `Resent-From` headers after the last linked pair. If there are no `X-Forwarded-*` headers, it considers all `Resent-From` headers. Each must contain one address (`addr`, `<addr>`, or `Name <addr>`). The Worker accepts quoted display names and skips malformed values and address lists.
  - `To`, `Cc`, `Received`, and `Return-Path` are not used for forwarding resolution.
  - The Worker checks `Resent-From` addresses first, then linked `source` addresses. It checks each group from innermost to outermost against `accounts[].recipients`, using the normal order above without the bare `*` pattern. The first match wins. Give each of your original addresses an exact or `*@domain` pattern: an address covered only by `*` gets different accounts when forwarded and when delivered directly, which creates two entries. If no candidate matches, resolution falls back to matching the SMTP envelope recipient in `accounts[].recipients`.
  - No `FALLBACK_FORWARD_TO` copy is sent.
- In `accounts[].recipients`, assign accounts for:
  1. Each original address (for example, `contact@example.com`),
  2. The forwarding source mailbox (for example, `me@gmail.example`), and
  3. The forwarding recipient itself (for example, `inbox@example.com`) as a fallback when forwarding headers are absent or unrecognized.
- **Limitations:** Senders can also set `X-Forwarded-*` and `Resent-From` headers, so never rely on them for sender verification or authentication. Verified forwarding paths are Cloudflare Email Routing → Gmail → Worker (`X-Forwarded-To` / `X-Forwarded-For` / `X-X-Forwarded-For`) and Microsoft 365 → Gmail → Worker (where `Resent-From: <addr>` was observed). Direct forwarding from Microsoft 365 to the Worker has not been verified with real mail, nor have other providers. Inspect real raw messages in your environment before relying on forwarding resolution.

### `rules`

Required array (may be `[]`). Every matching rule applies. Each rule object has:

- `all` (required, at least 1 condition): all conditions must match.
- `actions` (required, at least 1 action): applied when all conditions match.

Condition operators:

| Operator | Allowed fields | `value` | Matching behavior |
| --- | --- | --- | --- |
| `equals` | `fromAddress`, `fromName`, `to`, `cc`, `account`, `subject`, `messageId` | Required non-empty string | Exact match; case-insensitive except `messageId`. |
| `contains` | `fromAddress`, `fromName`, `to`, `cc`, `account`, `subject`, `messageId` | Required non-empty string | Substring match; case-insensitive except `messageId`. |
| `exists` | `fromAddress`, `fromName`, `to`, `cc`, `account`, `subject`, `messageId` | Omit | Matches when the field is present and non-empty. |
| `domain` | `fromAddress`, `to`, `cc` | Required domain without `@` | Matches the exact part after `@` (does not match subdomains); case-insensitive. |

For `to` and `cc`, any single matching address satisfies the condition.

Actions:

- `{"type":"archive"}`
- `{"type":"read"}`
- `{"type":"star"}`
- `{"type":"addTag","tagId":"<26-char tag ID>"}`

If an `addTag` target cannot be added (for example, missing permission, unknown tag, required fields on that tag, or a conflicting title template on another tag), the Worker retries without the rule's added tags, creates the entry with only the `Email` tag, and records the failure in `Import Warnings`.

### `rawEml`

Optional string; defaults to `"fallback"`.

- `"fallback"`: attach the original `.eml` in `Raw EML` only when import is partial, or keep it when re-importing an entry that already has `Raw EML` attached.
- `"always"`: always attach the original `.eml` in `Raw EML`.

### `rawRetentionDays`

Optional integer `>= 1`. When omitted, original `.eml` files stay in R2 indefinitely.

- Counts from when a message first finished importing (re-importing does not extend retention); originals for `queued` and `failed` messages are never deleted.
- After you add `rawRetentionDays`, cleanup starts with the next incoming message, the next `POST /retry`, the next accepted `POST /reimport`, or the next `POST /import` that queues a new message.
- Do not use an R2 bucket lifecycle rule instead: a lifecycle rule would also delete originals for messages not yet imported.
- Once an original is deleted from R2, that message cannot be re-imported.

## Operating the Worker

### Change configuration

1. Edit `packages/worker/config.json`.
2. Validate it from the repository root:

   ```bash
   pnpm exec tsx -e 'import { readFileSync } from "node:fs"; import { parseWorkerConfig } from "@inbox/schema"; parseWorkerConfig(JSON.parse(readFileSync("packages/worker/config.json", "utf8"))); console.log("config OK")'
   ```

3. Upload the updated secret from `packages/worker`:

   ```bash
   pnpm exec wrangler secret put INBOX_CONFIG < config.json
   ```

Changes to `accounts` and `forwardingRecipients` affect account selection until the ledger identifies a message. Retries and `/reimport` keep the recorded `Account`, `Message ID`, `Thread ID`, and deduplication key. If an invalid `INBOX_CONFIG` causes a fallback copy to be skipped, fixing the configuration later does not re-send that copy.

### Update the Worker

From the repository root, get the new code and dependencies first.

```bash
git pull
pnpm install --frozen-lockfile
```

If you already have a 22-field mapping, run `pnpm exec wrangler deploy` from `packages/worker`. Otherwise, complete the upgrade below. Keep your local `bucket_name` edit in `packages/worker/wrangler.jsonc`. Secrets, the R2 bucket, and the queue remain intact.

Updating to the historical import release requires no new configuration, secrets, bindings, or `Email` tag changes. On startup, the existing Durable Object automatically adds the import metadata columns and indexes to its SQLite ledger, and existing rows continue to be treated as live deliveries.

**Before rolling back**, stop submitting `POST /import` requests and resolve any failed imports. Wait until `GET /status` shows zero `queued` and `failed` messages for every mailbox in `imports`. Older Workers treat pending imports as live deliveries and ignore their direction and state.

If you are upgrading from an earlier 21-field version (before `Text Body`) or 20-field version (before `Subject`), follow this order:

1. **Add missing fields to the `Email` tag:**
   1. Issue a temporary setup token as in [Step 1](#1-create-the-email-tag). If you renamed any fields, `Inline Assets` subfields, or `Direction` variants on the `Email` tag, restore their original names first. Running `setup-tag` without a file argument always matches fields and variants by name, even when `MILOA_TAG_ID` is set.
   2. Run `pnpm --silent setup-tag > email-ids.new.json` without a file argument (set `MILOA_TAG_ID` if you renamed the tag or have multiple tags named `Email`). Write to a separate file so your existing `email-ids.json` is not overwritten if the command fails. Do not pass an older `email-ids.json` file because the file argument only verifies a current 22-field mapping by ID without making writes.
   3. `setup-tag` appends `Text Body` (and, if upgrading from a 20-field version, inserts `Subject` before `From Address`) while leaving the existing title template setting (unset or custom) unchanged. If you want entry titles to follow `Subject`, configure the `Email` tag's title template in miloa to use `Subject`.
   4. Revoke the setup token.

2. **Upload the 22-field `EMAIL_IDS` and deploy the Worker:**
   1. From `packages/worker`, upload the updated mapping with `pnpm exec wrangler secret put EMAIL_IDS < ../../email-ids.new.json` and deploy with `pnpm exec wrangler deploy`.
   2. Once both succeed, replace `email-ids.json` with `email-ids.new.json` in the repository root (so no untracked mapping file remains). No additional `MILOA_TOKEN` permissions are required.
   3. While Worker code and `EMAIL_IDS` are briefly out of sync during the switch, ingestion may pause (`invalid_config` or `schema_mismatch`). Incoming mail that arrives during the switch is still stored in R2 and queued in the Durable Object. Check `GET /status` afterward and run `POST /retry` if the queue paused.

3. **Update the plugin and recreate Email Inbox views:**
   - Follow [Update the plugin](plugin-setup.md#update-the-plugin) to upload the new plugin package, create a new Email Inbox view with all 22 field IDs, and delete the old view (older saved settings are rejected by strict validation).
   - After updating the plugin and before running body migration, older emails cannot display their plain-text version (`No plain text available`).

4. **Preview and run legacy body migration:**
   - Follow [Migrate legacy entry bodies](#migrate-legacy-entry-bodies) to run a read-only preview first, inspect the target IDs, and then apply the migration.

Existing entries imported before the `Subject` field existed do not have `Subject` backfilled (including by `migrate-body` or `/reimport`).

### Migrate legacy entry bodies

Older versions of the Worker stored plain-text email bodies in the miloa entry body. Use `pnpm migrate-body` to move those legacy bodies into `Text Body` (`body.txt`, `text/plain; charset=utf-8`) and clear the entry body for your own notes.

Do not use `/reimport` for this migration: original `.eml` files in R2 may already have expired under `rawRetentionDays`, `/reimport` also overwrites other content fields (`Snippet`, `HTML Body`, `Attachments`, `Inline Assets`, `Raw EML`, `Import Warnings`), and `/reimport` intentionally leaves the entry body untouched.

1. **Issue a separate, least-privilege migration token** (do not reuse the `setup-tag` token or the Worker's long-lived `MILOA_TOKEN`). Migration needs read access to `Email` entries, write access to `Email` entry fields and bodies, read access to the `Email` tag definition, and file read/write access. It does **not** need tag modification or management permissions (`Tags` write) or entry `Manage` permission:
   - **In a workspace without roles:** open **Settings > Access tokens**, set matcher to **Any of these tags** = `Email`, grant **Entries** read and write, **Tags** read, and **Files** read and write, leave **Tags** write and all other permissions unset, and set **Expires** to **30 days**.
   - **In a workspace with roles:** open **Settings > Roles** and create a temporary workspace role with every permission turned off. On the `Email` tag's **Permissions** tab, allow **Tags**: **Read** and **Edit field values**, and **Entries**: **Read** and **Edit title & body** (**Manage** is not needed). Then open **Settings > Access tokens**, select only this role (remove `@workspace`), set Access mode to **Read & write**, and set **Expires** to **30 days**.

2. **Run a read-only preview first** from the repository root using the 22-field `email-ids.json` file. Connection variables match `setup-tag` (`MILOA_WORKSPACE_ID`, `MILOA_SETUP_TOKEN` set to your migration token, optional `MILOA_API_URL` defaulting to `https://api.miloa.io`, and optional `MILOA_TAG_ID` which is checked against `tagId` in the file):

   ```bash
   export MILOA_WORKSPACE_ID=...
   read -rs MILOA_SETUP_TOKEN && export MILOA_SETUP_TOKEN
   pnpm migrate-body email-ids.json
   ```

   Without `--apply`, `migrate-body` performs no writes. It verifies the `Email` tag against `email-ids.json`, scans every page of `Email` entries (including archived entries), and checks each non-empty entry body against the legacy Worker format. For bodies without a truncation marker, it also compares the restored excerpt to `Snippet` when present. For eligible bodies, it checks any existing `Text Body` file against the restored text.

   **Check every entry marked `would_migrate` or `would_clear` for notes.** A plain-text note can look like part of the original message, especially if `Snippet` is missing. Even when `Snippet` matches, it can miss notes after a signature separator or beyond the first 1 KiB of the excerpt. Migration can move those notes into `Text Body`, where a later `/reimport` can overwrite them. Save notes separately before applying and restore them to the entry body afterward. The command scans again when you apply it, so avoid editing entries during migration.

3. **Apply the migration** by passing `--apply` as the trailing argument after the IDs file, then unset and revoke the migration token (and delete any temporary role):

   ```bash
   pnpm migrate-body email-ids.json --apply
   unset MILOA_SETUP_TOKEN
   ```

   For eligible entries without `Text Body`, the command follows these steps.

   1. Restores the unescaped plain text (removing legacy Markdown escaping and `U+200B` directive neutralizers).
   2. Uploads `body.txt` (`text/plain; charset=utf-8`).
   3. Sets `Text Body` with `expected_revision` while keeping the current entry body intact.
   4. Re-reads the entry and downloads the file to verify it byte-for-byte against the restored text.
   5. Clears the entry body to `""` using the updated `expected_revision`.

   If both the entry body and `Text Body` are already present, `migrate-body` clears the entry body only when `Text Body` matches the restored text byte-for-byte. If a run is interrupted, re-running with `--apply` is safe: already-cleared entries are skipped as `empty`, and entries that already have a matching `Text Body` skip re-uploading and only clear the entry body.

#### Migration output, exit status, and manual handling

`migrate-body` never logs entry bodies, subjects, email addresses, or tokens. For every non-`empty` entry it prints one JSON line (`{"id":"<entry-id>","code":"<code>"}`), and prints a JSON summary of counts by code when the scan completes.

- **Exit status `0`:** The scan finished and every entry had a clean outcome (`empty`, `would_migrate`, `would_clear`, or `migrated`).
- **Exit status `1`:** Invalid CLI arguments (`invalid_arguments`), `MILOA_TAG_ID` mismatch (`tag_mismatch`), a fatal error (such as tag schema mismatch, `invalid_id`, or `http_401`, `http_429` or `http_503`), or at least one entry ended with an unchanged or failure code below.

| Code | Meaning | What to do |
| --- | --- | --- |
| `invalid_ids` | The mapping file is missing, unreadable, or invalid. | Check the path and use the 22-field mapping from `setup-tag`. |
| `schema_mismatch` | The tag definition does not match the saved mapping. | Check the workspace, tag, field IDs and types. Complete the tag upgrade and verify the mapping with `pnpm setup-tag email-ids.json` before trying again. |
| `empty` | Entry body is already empty (counted in summary only). | None. |
| `would_migrate` | Preview: eligible legacy body with no `Text Body` yet. | Confirm the entry ID does not hold handwritten notes, then run with `--apply`. |
| `would_clear` | Preview: eligible legacy body whose existing `Text Body` matches byte-for-byte. | Confirm the entry ID, then run with `--apply` to clear the entry body. |
| `migrated` | Applied: `Text Body` verified and entry body cleared. | None. |
| `unrecognized` | Entry body does not match legacy format/`Snippet`, or contains body-embedded file attachments (`file_ids`). Left untouched. | Open the entry by ID in miloa. Keep your notes or embedded files in the entry body, and if you also want plain text in `Text Body`, upload `body.txt` manually. |
| `mismatch` | `Text Body` is not a file or its bytes do not match the restored entry body (either on an existing `Text Body` or when verifying a newly uploaded file). Entry body was not cleared. | Open the entry by ID, compare `Text Body` and the entry body, and resolve manually. |
| `changed` | Re-reading the entry after setting `Text Body` showed unexpected changes; entry body was not cleared. | Open the entry by ID to check concurrent edits or notes, then re-run preview/`--apply` or resolve manually. |
| `http_409` | A conflict occurred, for example because the entry changed during migration. | Check the entry and preserve any notes before previewing again. |
| `too_large`, `upload_failed`, `invalid_entry`, `http_<status>`, `request_failed` | Upload size limit exceeded, incomplete upload, invalid entry payload, or HTTP/network error. A lost response can mean a write succeeded. Check the entry and preview again. An upload interrupted before the field was set can leave an unattached file. | Fix the cause (for example, replace an expired token on `http_401`, wait and retry after `http_429`/`http_503`, or handle `too_large` manually) and re-run. |

### Manage retention

Set or adjust `rawRetentionDays` in `packages/worker/config.json`, validate it, and upload `INBOX_CONFIG` using the steps in [Change configuration](#change-configuration). Cleanup begins on the next incoming message, the next `POST /retry`, the next accepted `POST /reimport`, or the next `POST /import` that queues a new message.

### Check status and stuck mail

1. Inspect the queue state:

   ```bash
   curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker-url>/status
   ```

   - `gate`: `null` when there is no global wait. A configuration, token, or schema problem sets `kind: "pause"` (retried every 15 minutes). HTTP 429 or 503 sets `kind: "wait"`. [Historical imports](#import-historical-email) can still be waiting after the global wait ends.
   - `counts`: counts for `queued`, `done`, `duplicate`, and `failed` across both live deliveries and historical imports.
   - `imports`: array of per-mailbox progress objects for historical imports, each with `mailbox`, `queued`, `done`, `duplicate`, and `failed`, ordered by `mailbox`.
   - `importUntil`: earliest time that historical imports can resume after a rate limit, in Unix milliseconds. This is `null` when there is no extra wait. A global pause can still delay processing.
   - `messages`: latest 100 failed and retrying messages (both live deliveries and historical imports) with `id`, `state`, `attempts`, `next_at`, `error`, `received_at`, `raw_key`, and `stage` (no addresses or subjects).

2. Decode `error` (JSON containing `stage`, `status`, and `code`):
   - `code: "invalid_config"`: check `INBOX_CONFIG`, `EMAIL_IDS`, `MILOA_WORKSPACE_ID`, `MILOA_TOKEN`, and `MILOA_API_URL` if you set it.
   - `status: 401`: replace `MILOA_TOKEN` with `pnpm exec wrangler secret put MILOA_TOKEN`.
   - `stage: "schema"` with `status: 404` or `403`: the token cannot see the `Email` tag; check tag permissions.
   - `code: "schema_mismatch"`: a field on the `Email` tag was deleted or changed type.

3. After fixing the cause, clear the pause and requeue failed messages:

   ```bash
   curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker-url>/retry
   ```

   Add `?id=3` to requeue a single failed message. Receiving `{"retried":0}` after a pause is normal: the count covers `failed` messages only, while `queued` mail resumes automatically. A retry keeps the `importUntil` deadline. If a failure has scrolled out of `messages`, use the ledger ID in the alert or omit `id` to retry all failures.

4. Download the original `.eml` of a stuck message from `packages/worker`:

   ```bash
   pnpm exec wrangler r2 object get my-inbox-raw/<raw_key> --remote --file message.eml
   ```

5. Stream Worker logs from `packages/worker`:

   ```bash
   pnpm exec wrangler tail
   ```

   Mail rejected by Cloudflare itself never reaches the Worker; check **Email Routing > Activity log** in the Cloudflare dashboard.

### Re-import a message

After updating the Worker, you can re-import messages one at a time while their original `.eml` remains in R2 (for example, messages over 8 MiB that an older version imported with headers only).

1. With `ADMIN_TOKEN` set, queue a re-import by miloa entry ID:

   ```bash
   curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "https://<worker-url>/reimport?entry_id=<entry-id>"
   ```

   - `entry_id` is the 26-character miloa entry ID, not the numeric ledger `id` from `/status` and not the email `Message-ID` header.
   - Responses: `{"queued":1}` when one completed (`done`) message is queued; `{"queued":0}` when no completed message matches, the message is in progress or failed, or its original is recorded as deleted.
   - Error statuses: `404` when `ADMIN_TOKEN` is unset, `401` on token mismatch, and `400` when `entry_id` is missing or malformed.

2. Check progress and errors asynchronously with `GET /status`. If a re-import moves to `failed`, `POST /retry` requeues `failed` messages as usual.

What re-import updates and preserves:

- Updates `Snippet`, `Text Body`, `HTML Body`, `Attachments`, `Inline Assets`, `Raw EML`, and `Import Warnings`. Manual edits to those fields can be overwritten. Re-import refreshes parse warnings while retaining earlier rule-action warnings (`Tags omitted (...)` and `Archive failed: ...`), and attempts to retain `Raw EML` if the entry already has it, if `rawEml` is `"always"`, or if the re-import is partial.
- Preserves the entry body (your notes), `Read`, `Starred`, tags, archived state, `Account`, `Message ID`, `Thread ID`, and the ledger deduplication key (re-importing does not reassign an existing message to another account). Re-importing does not overwrite `Subject` or the entry's manual title (a custom title template that references updated fields can still change the derived title).
- Does not restore an entry deleted in miloa.
- Does not reset R2 retention (`rawRetentionDays` still counts from when the message first finished importing). While a re-import is `queued` or `failed`, the original stays in R2 even past expiration for recovery or `POST /retry`; once it succeeds, the original deadline applies again and an already-expired original becomes eligible for deletion.

### Import historical email

To preview and import Gmail Takeout or other `.mbox` files, use `pnpm import-mail` as described in [docs/import-mail.md](import-mail.md).

To integrate directly with the Worker API, use `POST /import/check` to skip messages already in the ledger and `POST /import` to queue the rest, one per request.

Both endpoints require `Authorization: Bearer $ADMIN_TOKEN` and `Content-Length`. Keep mailbox addresses and message content in the request body. In the examples, set `WORKER_URL` to the Worker URL without a trailing slash. The sample key is for one message only.

#### Check already-registered keys (`POST /import/check`)

Generate a stable key for each message by hashing its source mailbox address and stable source identifier with SHA-256. Use the same key on every retry.

- **Headers:** `Authorization: Bearer <ADMIN_TOKEN>` and `Content-Length` (decimal byte length of the JSON body).
- **Request body:** JSON object `{"keys":[...]}` (no unknown keys), at most 16 KiB (16,384 bytes), containing 1 to 100 keys. Each key must be a 64-character lowercase hexadecimal string (`[0-9a-f]{64}`).
- **Response (`200 OK`):** JSON object `{"existing":[...]}` containing the deduplicated subset of submitted keys already present in the ledger in any state, including failed messages and messages whose originals have expired.

```bash
body='{"keys":["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"]}'
curl -X POST \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Content-Length: $(printf %s "$body" | wc -c | tr -d ' ')" \
  --data-binary "$body" \
  "$WORKER_URL/import/check"
```

For a new key, the Worker returns the following JSON.

```json
{"existing":[]}
```

#### Submit a message (`POST /import`)

Submit one historical message per request.

- **Headers:**
  - `Authorization: Bearer <ADMIN_TOKEN>`
  - `Content-Length`: total byte length of the entire request body (metadata JSON bytes plus raw RFC 5322 message bytes).
  - `Import-Metadata-Length`: exact UTF-8 byte length of the leading metadata JSON prefix (`1` to `4096`).
- **Request body:** UTF-8 JSON metadata object (strict UTF-8, up to 4096 bytes) immediately followed with **no separator** by the raw RFC 5322 `.eml` bytes (`1` byte to `25 MiB` / `26,214,400` bytes).

All metadata fields are required. The Worker rejects unknown fields.

| Field | Format and behavior |
| --- | --- |
| `key` | 64-character lowercase hexadecimal string (`[0-9a-f]{64}`). Deterministic per-message idempotency key. The original is stored in R2 at `import/<key>.eml`. |
| `mailbox` | Email address (up to 254 characters, normalized to lowercase), for example `archive@example.com`. Used for account resolution and `imports[].mailbox` progress grouping. |
| `receivedAt` | Integer Unix timestamp in milliseconds (from `0001-01-01T00:00:00Z` through `9999-12-31T23:59:59.999Z`). Stored as the entry's `Received At` (incremented by 1 ms if another ledger row already uses the exact same millisecond). |
| `direction` | `"Inbound"` or `"Outbound"`. |
| `state` | Either `"rules"` or an explicit object `{"read":<bool>,"starred":<bool>,"archived":<bool>}` with all three boolean fields and no unknown keys. |

- **`Outbound` messages** are always imported as read and archived. When `state` is an explicit object, both `read` and `archived` must be `true` (otherwise the request is rejected with `400`). `starred` may be `true` or `false`. When `state` is `"rules"`, `Outbound` messages are imported with `read: true`, `archived: true`, and `starred: false`.
- **`Inbound` messages** with `state: "rules"` apply matching `rules` actions (`read`, `star`, `archive`). An explicit `state` object sets those three flags directly instead of using rule flag actions.
- **`addTag` rules** always apply to matching messages for both `Inbound` and `Outbound`, whether `state` is `"rules"` or an explicit object.
- **Account resolution and delivery behavior:** `Inbound` imports resolve forwarding headers against `accounts[].recipients` (excluding bare `*`) even when `mailbox` is absent from `forwardingRecipients`. If no source matches, the Worker uses `mailbox`. `Outbound` imports match `mailbox` directly against `accounts[].recipients`. Historical imports never send `FALLBACK_FORWARD_TO` copies.
- **Deduplication and threading:** Historical imports share the same ledger deduplication (`Account`, `Message-ID`, lowercased `From` address, and `Date`) and `Message-ID` / `In-Reply-To` / `References` threading as live deliveries. An import matching an existing message is recorded as `duplicate` without modifying the existing entry.
- If a live delivery matches an import that has yet to create an entry, the Worker gives the original row live priority and alerts. A queued import starts a fresh retry cycle and keeps its saved uploads and any pending creation check. If the import already failed, the alert identifies the original ledger row to retry.

To submit `message.eml`, send the metadata and message together. The following example lets curl calculate `Content-Length` from the combined bytes.

```bash
meta='{"key":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","mailbox":"archive@example.com","receivedAt":1704067200000,"direction":"Inbound","state":"rules"}'
meta_len=$(printf %s "$meta" | wc -c | tr -d ' ')
{ printf %s "$meta"; cat message.eml; } | curl \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  -H "Import-Metadata-Length: $meta_len" \
  --data-binary @- \
  "$WORKER_URL/import"
```

`200 {"accepted":true}` means the key is in the ledger. The Worker processes new submissions asynchronously. For a registered key, the Worker skips both the R2 write and the queue, even after the original expires.

#### Error statuses and resuming

Error responses from `/import/check` and `/import` return an empty body and never echo message content or credentials.

| Status | Cause | Caller action |
| --- | --- | --- |
| `400` | Empty body (`Content-Length: 0`), malformed JSON or UTF-8, unknown fields, invalid key/count (`1`–`100` keys on `/import/check`), missing or out-of-range `Import-Metadata-Length` (`1`–`4096`), empty raw message (`Content-Length <= Import-Metadata-Length`), truncated metadata prefix, invalid metadata field values, or `Outbound` with explicit `read: false` or `archived: false`. | Fix the request framing or metadata before retrying. |
| `401` | Missing or wrong `Authorization: Bearer` token. | Check `ADMIN_TOKEN`. |
| `404` | `ADMIN_TOKEN` secret is not set on the Worker (or wrong HTTP method/path). | Set `ADMIN_TOKEN` and verify the endpoint path and method. |
| `411` | Missing or non-numeric `Content-Length` header. | Send the exact decimal `Content-Length` header. |
| `413` | `/import/check` body exceeds 16 KiB (16,384 bytes), or `/import` raw message portion (`Content-Length - Import-Metadata-Length`) exceeds 25 MiB (26,214,400 bytes). | Split `/import/check` batches to fit within 16 KiB, or handle messages over 25 MiB outside this endpoint. |
| `503` | Transient storage or ledger error (for example, R2 write failure, stream length mismatch, or Durable Object registration error). | Retry with back-off using the same `key`. |

After a `503`, timeout, or lost response, use `POST /import/check` or repeat `POST /import` with the **same key and message**. If R2 already holds the original, the Worker can finish registration without replacing it. Never reuse a key for different content.

#### Priority, rate limits, alerts, and recovery

- **Live-mail priority:** The Worker picks live deliveries that are due before it starts another import. When an in-progress import uploads many files, it checks for new arrivals between batches of 32 uploads.
- **Overload and rate-limit back-off (HTTP 429 / 503):** The Worker honors `Retry-After` or backs off exponentially if no delay is given. Live deliveries can resume when the global wait ends. Imports wait another 30 seconds after either kind of delivery triggers a limit. The extra delay doubles on repeated failures up to 5 minutes.
- **Alerts:** Failures on individual historical imports (single-message rejections, rate-limit waits, or repeated retry attempts) do not send `ALERT_EMAIL` notifications and do not consume the 1-hour alert window for live deliveries. A global `pause` (such as invalid configuration, an expired `MILOA_TOKEN`, or `schema_mismatch`) still sends an alert even if triggered while processing an import.
- **Progress and recovery:** Monitor per-mailbox progress in `GET /status` under `imports` (`mailbox`, `queued`, `done`, `duplicate`, `failed`). Top-level `counts` includes both live deliveries and historical imports. Check `messages` for recent failures. Recover historical imports with `POST /retry` (all failed messages) or `POST /retry?id=<id>` (one failed message). See [Check status and stuck mail](#check-status-and-stuck-mail).

### Switch from forwarding to direct delivery

If Cloudflare Email Routing currently forwards your addresses to another mailbox (such as Gmail) that forwards back into this Worker, switch **one address at a time** so you can verify account assignment, threading, deduplication, and loop prevention before moving the next address.

Example delivery path for one address:

- **Before:** `contact@example.com` → Cloudflare → `me@gmail.example` → Gmail → `inbox@example.com` → Worker
- **After:** `contact@example.com` → Worker → copy (`FALLBACK_FORWARD_TO`) → `me@gmail.example` → `inbox@example.com` → Worker

#### Before switching

1. Verify the fallback destination with Cloudflare (see [Step 5](#5-set-up-fallback-forwarding-and-alerts)). Use an address without `+detail` until you verify how your provider handles it. If a relay strips `+detail`, the forwarding records no longer match. Gmail's behavior here is unverified.
2. In Gmail, confirm **Keep Gmail's copy in the Inbox** is enabled.
3. Before setting `FALLBACK_FORWARD_TO`, add the return address to `forwardingRecipients`. Update and upload `packages/worker/config.json` as described in [Change configuration](#change-configuration). Keep the same account names across the switch.

   Every direct address that sends a fallback copy must match `accounts[].recipients`. Without a match, the direct delivery uses the lowercased address as `Account`. The returned copy can land in the forwarding recipient's account and create a second entry.

   ```json
   {
     "rawEml": "fallback",
     "forwardingRecipients": ["inbox@example.com"],
     "accounts": [
       { "name": "Contact", "address": "contact@example.com", "recipients": ["contact@example.com"] },
       { "name": "Mailbox", "address": "me@gmail.example", "recipients": ["me@gmail.example"] },
       { "name": "Relay", "address": "inbox@example.com", "recipients": ["inbox@example.com"] }
     ],
     "rules": []
   }
   ```

4. Confirm that mail forwarded to `inbox@example.com` reaches the Worker. If you want copies, set `FALLBACK_FORWARD_TO` to the verified address (`me@gmail.example`).
5. Check `GET /status`. Confirm that `gate` is `null`, `counts.queued` is `0`, and there are no unresolved `failed` messages.
6. From an external account, send a test message to `contact@example.com` while the rule still forwards to Gmail. Confirm the entry has `Account` set to `Contact`. Record its `Thread ID`.
7. Inspect the saved `.eml` in R2. Alternatively, set `"rawEml": "always"` before the test and download `Raw EML` from the entry. Confirm that adjacent `X-Forwarded-To` and `X-Forwarded-For` (or `X-X-Forwarded-For`) pairs link `inbox@example.com` → `me@gmail.example` → `contact@example.com`. If the records do not match, stop before changing the rule.

#### Switch and verify one address

1. In Cloudflare **Email Routing > Routing Rules**, edit the existing rule for `contact@example.com`. Change its action to **Send to a Worker**, select `miloa-email-inbox`, and select **Save**. Deleting and recreating the rule can leave a gap in delivery.
2. From the external account, send a new message to `contact@example.com`. Then send a reply to the earlier forwarded test message, keeping `contact@example.com` as the recipient. Check each delivery separately before sending the next.
3. Confirm each message creates one entry with `Account` set to `Contact`. The reply must share the earlier message's `Thread ID`.
4. If fallback forwarding is enabled, check for one copy per message in `me@gmail.example`. In Gmail, select **Show original** and look for `X-Miloa-Inbox-Copy: 1`.
5. For each copy Gmail forwards back, confirm that `counts.duplicate` in `GET /status` increases by one. Check that no further copies arrive. Inspect the returned `.eml` in R2 for the marker and both forwarding pairs. Duplicate deliveries have no separate entry in miloa.

#### Deduplication limits and recovery

- **How duplicates are detected:** The ledger treats two deliveries as duplicates when `Account`, `Message-ID`, `From` address (case-insensitive), and `Date` (sent timestamp) all match.
- **Known edge cases:** Depending on the delivery path, a message addressed to multiple recipients may arrive as separate per-address deliveries or combined into a single delivery. If a relay adds a missing `Message-ID` on one path, or alters `Message-ID`, `From`, `Date`, or forwarding headers, the Worker may create two entries instead of deduplicating or assign a different `Account`. Even if the headers stay unchanged, a forwarded copy creates a separate entry if `Resent-From` selects a different `Account` from the direct delivery.
- **Failed first arrival:** If the first arrival fails after being identified in the ledger, a later arrival of the same message is recorded as `duplicate` and does not create an entry on its own. Recover the failed first message with `POST /retry` (or `POST /retry?id=<id>`).

#### Roll back

If anything looks wrong (unexpected `Account`, missing fallback copy, duplicate entries, repeated forwarding, or delivery errors):

1. If copies keep circulating, disable `FALLBACK_FORWARD_TO` first. From `packages/worker`, run `pnpm exec wrangler secret delete FALLBACK_FORWARD_TO`.
2. **Edit the same Cloudflare Email Routing rule** back to its previous forwarding destination (for example, `me@gmail.example`) and save. Do not delete the rule.
3. Send an external test message to confirm forwarding resumes.
4. Check `GET /status` and run `POST /retry` if any failed first-arrival message needs recovery.

### Stop using the Worker

Follow this exact order to avoid losing mail:

1. **Change mail delivery first:**
   - If you forward mail from another provider (such as Gmail), turn off forwarding at the source provider.
   - If you moved a domain's MX records to Cloudflare, move MX records to the new mail provider first ([Remove a domain from Email Routing](https://developers.cloudflare.com/email-service/configuration/domains/#remove-a-domain-from-email-routing)).
   - **Delivery impact:** Disabling a routing rule causes mail to that address to bounce unless a catch-all rule takes it. Disabling Email Routing removes the MX records and stops all mail for the domain.
2. Check `/status` and wait until `counts.queued` is `0`; resolve or export any `failed` messages.
3. Delete the Worker from `packages/worker` (this also deletes the Durable Object ledger):

   ```bash
   pnpm exec wrangler delete
   ```

4. Empty the R2 bucket, then delete it (the bucket is not removed by `wrangler delete`):

   ```bash
   pnpm exec wrangler r2 bucket delete my-inbox-raw
   ```

5. Revoke the Worker token in miloa. Existing email entries in miloa remain.

## Local trial without Cloudflare

Use a test miloa workspace.

1. Create `packages/worker/.dev.vars` (git-ignored) with single-quoted values:

   ```dotenv
   MILOA_API_URL='...'
   MILOA_WORKSPACE_ID='...'
   MILOA_TOKEN='...'
   INBOX_CONFIG='{...one line...}'
   EMAIL_IDS='{...one line...}'
   ADMIN_TOKEN='...'
   ```

2. Start the Worker locally:

   ```bash
   cd packages/worker && pnpm exec wrangler dev
   ```

3. Send a sample `.eml` file (it must include a `Message-ID` header):

   ```bash
   curl --request POST 'http://localhost:8787/cdn-cgi/local/email?from=sender@example.org&to=forward@inbox.example.com' --data-binary @message.eml
   ```

R2, the Durable Object, and forwarding are simulated locally.
