# miloa-email-inbox

`miloa-email-inbox` receives email on a Cloudflare Email Worker and stores each message as an entry with the `Email` tag in miloa.

## Current status

- The Cloudflare Email Worker (`@inbox/worker`) can be set up and used now.
- The miloa View Plugin (`@inbox/plugin`) is not ready yet; it currently renders nothing. Imported mail is read as ordinary entries in miloa.

## How it works

1. The Worker's `email()` handler stores each original message in Cloudflare R2, registers it with one Durable Object, and returns. If storing fails, the handler throws and Cloudflare answers with a temporary 4xx SMTP response so the sending server can retry under its own policy ([Cloudflare Email Handler: Error handling](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/#error-handling)).
2. The Durable Object parses one message at a time and creates one miloa entry with the `Email` tag. Duplicate deliveries of the same message create one entry.
3. If miloa is unreachable, messages remain queued and retry with increasing delays (starting at 30 seconds, doubling up to 60 minutes per message).

## Packages

- `packages/schema` (`@inbox/schema`): `Email` tag schema (`packages/schema/email-tag.json`), TypeScript types, and runtime config and entry helpers.
- `packages/worker` (`@inbox/worker`): Cloudflare Email Worker that receives, stores, parses, and ingests email into miloa.
- `packages/plugin` (`@inbox/plugin`): miloa View Plugin for reading email entries (placeholder view; data hooks for list, thread, and search are in `src/data`).
- `scripts/setup-tag.ts` and `scripts/setup.ts`: CLI (`pnpm setup-tag`) that manages the `Email` tag and outputs the `EmailIds` JSON mapping.

## Setup

Follow [docs/worker-setup.md](docs/worker-setup.md) to set up the `Email` tag, deploy the Worker, configure Cloudflare Email Routing, and operate the inbox.

## Notices and known limits

- **Untrusted content:** Mail bodies are untrusted text anyone can send you. If a bot or AI reads them, limit its write permissions.
- **Shared workspaces:** In a shared workspace, read and starred state is shared, and depending on roles other members can read the mail.
- **Attachment retention on delete:** Deleting an email entry does not delete its attachment files (miloa has no public API for deleting files).
- **Spam filtering:** Mail received directly on your own domain does not pass Gmail's spam filter. Cloudflare does refuse mail that fails the sender's DMARC policy or comes from blocklisted IPs.
- **Message size limits:** Cloudflare rejects inbound messages over 25 MiB ([Cloudflare Email Service limits](https://developers.cloudflare.com/email-service/platform/limits/)). For messages over 8 MiB, only headers are imported and the original message is attached in `Raw EML`.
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
