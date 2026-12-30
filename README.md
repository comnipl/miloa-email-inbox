# miloa-email-inbox

`miloa-email-inbox` receives email on a Cloudflare Email Worker and stores each message as an entry with the `Email` tag in miloa.

## Current status

- Both the Cloudflare Email Worker (`@inbox/worker`) and the miloa View Plugin (`@inbox/plugin`) can be set up and used now.
- No GitHub Release has been published yet, so build the plugin package locally (`pnpm --filter @inbox/plugin build`) until a release is published.

## How it works

1. The Worker's `email()` handler stores each original message in Cloudflare R2, registers it with one Durable Object, and returns. If storing fails, the handler throws and Cloudflare answers with a temporary 4xx SMTP response so the sending server can retry under its own policy ([Cloudflare Email Handler: Error handling](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/#error-handling)).
2. The Durable Object parses one message at a time and creates one miloa entry with the `Email` tag, storing the canonical subject in `Subject` and the plain-text body in `Text Body` (`body.txt`) while leaving the entry body empty for your own notes. Newly created `Email` tags derive entry titles from `Subject` automatically. Duplicate deliveries of the same message create one entry.
3. If miloa is unreachable, messages remain queued and retry with increasing delays (starting at 30 seconds, doubling up to 60 minutes per message).

## Packages

- `packages/schema` (`@inbox/schema`): `Email` tag schema (`packages/schema/email-tag.json`), TypeScript types, and runtime config and entry helpers.
- `packages/worker` (`@inbox/worker`): Cloudflare Email Worker that receives, stores, parses, and ingests email into miloa.
- `packages/plugin` (`@inbox/plugin`): miloa View Plugin for reading, searching, and organizing email entries in threads or messages, including a sandboxed HTML email renderer.
- `scripts/setup-tag.ts` and `scripts/setup.ts`: CLI (`pnpm setup-tag`) that manages the `Email` tag and outputs the `EmailIds` JSON mapping.
- `scripts/migrate-body.ts`, `scripts/migrate.ts`, and `scripts/legacy.ts`: CLI (`pnpm migrate-body`) that previews and migrates legacy Worker-written entry bodies into `Text Body` files.
- `scripts/import-mail.ts`, `scripts/mbox.ts`, `scripts/outlook.ts`, `scripts/outlook-auth.ts`, and `scripts/import.ts`: CLI (`pnpm import-mail`) that previews and imports historical email from `.mbox` files or Outlook (Microsoft Graph) through the Worker.

## Setup

Already using the inbox? Follow the [upgrade steps](docs/worker-setup.md#update-the-worker) to update `EMAIL_IDS`, recreate the view, and migrate older email bodies.

1. Follow [docs/worker-setup.md](docs/worker-setup.md) to set up the `Email` tag, deploy the Worker, configure Cloudflare Email Routing, and operate the inbox.
2. Follow [docs/plugin-setup.md](docs/plugin-setup.md) to build or download `email-inbox.miloaplugin`, install the view plugin in miloa, and configure an Email Inbox view.
3. (Optional) Follow [docs/import-mail.md](docs/import-mail.md) to preview and import historical email from Gmail Takeout, other `.mbox` files, or Outlook (Microsoft Graph) through the Worker.

## Notices and known limits

- **No sending or replying:** `miloa-email-inbox` is for receiving, reading, and organizing email. It does not send, reply to, or forward mail.
- **Plugin permissions and external images:** The view plugin requests workspace-wide `entries:write` access. The host cannot limit it to the `Email` tag. External images load by default and can tell senders when you open an email. Turn them off in view settings. See [docs/plugin-setup.md](docs/plugin-setup.md) for details.
- **Untrusted content:** Mail bodies are untrusted text anyone can send you. If a bot or AI reads them, limit its write permissions.
- **Shared workspaces:** In a shared workspace, read and starred state is shared, and depending on roles other members can read the mail.
- **File retention on delete:** Deleting an email entry does not delete its stored files (`Text Body`, `HTML Body`, inline images, attachments, or `Raw EML`), because miloa has no public API for deleting files.
- **Spam filtering:** Mail received directly on your own domain does not pass Gmail's spam filter. Cloudflare does refuse mail that fails the sender's DMARC policy or comes from blocklisted IPs.
- **Message size limits:** Cloudflare rejects inbound messages over 25 MiB ([Cloudflare Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/)).
  - **Messages over 8 MiB:** Body text, HTML, referenced `cid:` inline images, and attachments are still imported, with transfer-encoded body reads capped at 512 KiB total for `text/plain` and 2 MiB total for `text/html`. Even for oversized HTML, plain text is preferred when present; otherwise, text is extracted from the leading portion of HTML that was read, and truncated HTML is not attached as `HTML Body`.
  - **Entry and file limits:** Plain text (including text extracted from HTML emails) is stored as `body.txt` (`text/plain; charset=utf-8`) in the optional `Text Body` file field. Empty text creates no file. The Worker leaves the entry body empty for your notes. It replaces NUL bytes with U+FFFD, skips Markdown escaping and `U+200B` insertion, and limits the file to 64 KiB of UTF-8 (appending `\n\n… (Message truncated)` when truncated). `Snippet` is truncated to 1 KiB. Truncating `Text Body` or `Snippet` alone does not add `Import Warnings` or attach `Raw EML`. `Subject` is truncated to 4 KiB of UTF-8. Each entry allows up to 256 files including `Text Body`, `HTML Body`, and `Raw EML`.
  - **Warnings and `Raw EML` fallback:** Exceeding the transfer-encoded body read caps above 8 MiB, truncating `Subject` past 4 KiB, exceeding the 256-file limit, omitting files that exceed miloa's upload link `max_size`, or failing to parse MIME content (which falls back to headers only) records `Import Warnings` and attempts to attach the original in `Raw EML`. If the original itself exceeds `max_size` and cannot be uploaded, that omission is also recorded in `Import Warnings`.
- **Configuration size limit:** Each Cloudflare Worker variable or secret is limited to 5 KB ([Cloudflare Workers limits: Environment variables](https://developers.cloudflare.com/workers/platform/limits/#environment-variables)), which limits the size of `INBOX_CONFIG`.

## Development

Enter the Nix development shell and install dependencies. The shell provides Node 24, pnpm via Corepack, and NixOS-ready `workerd` and Chromium binaries.

```bash
nix develop
pnpm install --frozen-lockfile
```

Run the workspace commands from the repository root.

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

## License

[MIT](LICENSE)
