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
   - Running `setup-tag` again produces the same output and makes no changes.
   - If multiple tags are named `Email`, the script stops; set `MILOA_TAG_ID` to choose one.

3. Revoke the setup token in miloa.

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

   Each Cloudflare Worker variable or secret is limited to 5 KB ([Cloudflare Workers limits: Environment variables](https://developers.cloudflare.com/workers/platform/limits/#environment-variables)). `email-ids.json` is about 1.2 KB. Roughly 28 single-condition rules fit in minified JSON (estimate).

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
   {"gate":null,"counts":{"queued":0,"done":0,"duplicate":0,"failed":0},"messages":[]}
   ```

   Without `ADMIN_TOKEN` set, `/status`, `/retry`, and `/reimport` return 404; a wrong token returns 401. This check does not test `MILOA_TOKEN` or `INBOX_CONFIG`; the first incoming message does.

### 5. Set up fallback forwarding and alerts

Fallback forwarding is recommended for the first few weeks. Both fallback forwarding and failure alerts require a verified destination address in Cloudflare.

1. Verify each destination address (this can be done before onboarding a domain; see [Cloudflare Email Routing: Destination addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/)):
   1. Open **Compute > Email Service > Email Routing > Destination Addresses** in the Cloudflare dashboard.
   2. Submit the destination address.
   3. Open the email from Cloudflare and select **Verify email address**.

2. Review the optional secrets before setting them:
   - `FALLBACK_FORWARD_TO`: forwards every received message to this address, whether or not storing in R2 succeeded. Use a mailbox that does not forward back to this Worker, directly or indirectly, or mail will loop (never use a Gmail account that forwards to this Worker). If storing fails and the sender retries, the fallback mailbox can receive the message twice. A failed forward is logged as `forward_failed` and does not fail message ingestion.
   - `ALERT_FROM` and `ALERT_TO`: sends an email when ingestion pauses or a message fails (at most one alert per hour). `packages/worker/wrangler.jsonc` already defines the `ALERT_EMAIL` binding. Set `ALERT_FROM` to an address on a domain onboarded to Email Service (Email Routing alone is enough when `ALERT_TO` is a verified destination address; see [Cloudflare Email Service limits: Verified destination addresses](https://developers.cloudflare.com/email-service/platform/limits/#verified-destination-addresses)). Set `ALERT_TO` to a verified destination address outside this inbox so alerts do not wait in a paused queue.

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
| `recipients` | Yes | Non-empty array of envelope recipient patterns: an exact address (`forward@inbox.example.com`), `*@domain` (`*@example.org`), or `*`. Each recipient pattern may appear only once across all accounts. |

Account selection uses the SMTP envelope recipient, not message headers, in this order:

1. Exact address
2. Address without `+detail`
3. `*@domain`
4. `*`

If no account matches, the message is still imported with `Account` set to the recipient address and `Import Warnings` set to `"No account matched the recipient."`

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

If an `addTag` target cannot be added (for example, missing permission, unknown tag, or required fields on that tag), the entry is still created with only the `Email` tag and the failure is recorded in `Import Warnings`.

### `rawEml`

Optional string; defaults to `"fallback"`.

- `"fallback"`: attach the original `.eml` in `Raw EML` only when import is partial, or keep it when re-importing an entry that already has `Raw EML` attached.
- `"always"`: always attach the original `.eml` in `Raw EML`.

### `rawRetentionDays`

Optional integer `>= 1`. When omitted, original `.eml` files stay in R2 indefinitely.

- Counts from when a message first finished importing (re-importing does not extend retention); originals for `queued` and `failed` messages are never deleted.
- After you add `rawRetentionDays`, cleanup starts with the next incoming message, the next `POST /retry`, or the next accepted `POST /reimport`.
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

Changes apply to messages not yet imported.

### Update the Worker

From the repository root:

```bash
git pull
pnpm install --frozen-lockfile
cd packages/worker && pnpm exec wrangler deploy
```

Keep your local `bucket_name` edit in `packages/worker/wrangler.jsonc`. Secrets, the R2 bucket, and the queue remain intact.

### Manage retention

Set or adjust `rawRetentionDays` in `packages/worker/config.json`, validate it, and upload `INBOX_CONFIG` using the steps in [Change configuration](#change-configuration). Cleanup begins on the next incoming message, the next `POST /retry`, or the next accepted `POST /reimport`.

### Check status and stuck mail

1. Inspect the queue state:

   ```bash
   curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker-url>/status
   ```

   - `gate`: `null` when running; `kind: "pause"` when stopped for a config, token, or schema problem (retried every 15 minutes); `kind: "wait"` when miloa asked to slow down or is overloaded (HTTP 429 or 503).
   - `counts`: counts for `queued`, `done`, `duplicate`, and `failed`.
   - `messages`: latest 100 failed and retrying messages with `id`, `attempts`, `next_at`, `error`, and `raw_key` (no addresses or subjects).

2. Decode `error` (JSON containing `stage`, `status`, and `code`):
   - `code: "invalid_config"`: check `INBOX_CONFIG`, `EMAIL_IDS`, `MILOA_WORKSPACE_ID`, and `MILOA_TOKEN`.
   - `status: 401`: replace `MILOA_TOKEN` with `pnpm exec wrangler secret put MILOA_TOKEN`.
   - `stage: "schema"` with `status: 404` or `403`: the token cannot see the `Email` tag; check tag permissions.
   - `code: "schema_mismatch"`: a field on the `Email` tag was deleted or changed type.

3. After fixing the cause, clear the pause and requeue failed messages:

   ```bash
   curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker-url>/retry
   ```

   Add `?id=3` to requeue a single failed message. Receiving `{"retried":0}` after a pause is normal: the count covers `failed` messages only, while `queued` mail resumes automatically.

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

- Updates the entry body, `Snippet`, `HTML Body`, `Attachments`, `Inline Assets`, `Raw EML`, and `Import Warnings`. Manual edits to those parts can be overwritten.
- Preserves `Read`, `Starred`, tags, archived state, subject, and `Thread ID`.
- Does not restore an entry deleted in miloa.
- Does not reset R2 retention (`rawRetentionDays` still counts from when the message first finished importing). While a re-import is `queued` or `failed`, the original stays in R2 even past expiration for recovery or `POST /retry`; once it succeeds, the original deadline applies again and an already-expired original becomes eligible for deletion.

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
