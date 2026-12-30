# AGENTS.md

## Workspace Overview

- `packages/schema` (`@inbox/schema`) defines the `Email` tag schema (`packages/schema/email-tag.json`), TypeScript types (`Email`, `WorkerConfig`, `EmailIds`), and runtime functions such as `parseWorkerConfig`, `parseEmailIds`, `encodeEmail`, and `decodeEmail`.
- `packages/worker` (`@inbox/worker`) is the Cloudflare Email Worker that receives, stores, parses, and ingests emails into miloa (`src/index.ts` handlers and `Env`, `src/inbox.ts` Durable Object, `src/ledger.ts` SQLite ledger, `src/parseMail.ts`, `src/miloa.ts` API client), along with `config.example.json` and `wrangler.jsonc` bindings (the bucket name is a placeholder).
- `packages/plugin` (`@inbox/plugin`) is the miloa View Plugin for reading email entries. `src/Inbox.tsx` and `src/Settings.tsx` use the mailbox hooks in `src/data`. The isolated HTML renderer lives in `src/html-email`.
- `scripts/setup-tag.ts` and `scripts/setup.ts` provide the `pnpm setup-tag` CLI that manages the `Email` tag and prints the `EmailIds` JSON mapping.
- `scripts/migrate-body.ts`, `scripts/migrate.ts`, and `scripts/legacy.ts` provide the `pnpm migrate-body` CLI that previews and migrates legacy Worker-written entry bodies into `Text Body` files.
- `scripts/import-mail.ts`, `scripts/mbox.ts`, `scripts/outlook.ts`, `scripts/outlook-auth.ts`, and `scripts/import.ts` provide the `pnpm import-mail` CLI that previews and imports historical email from `.mbox` files or Outlook (Microsoft Graph) through the Worker.

## Commands and Build Outputs

Use `nix develop` (Node 24, pnpm via Corepack, and NixOS `workerd` and Chromium) and install dependencies with `pnpm install --frozen-lockfile`.

- `pnpm typecheck` runs `tsc --noEmit && tsc -p packages/worker`.
- `pnpm lint` runs `eslint .`.
- `pnpm test` runs `vitest run`. Worker tests run in `workerd` through `@cloudflare/vitest-plugin` (`packages/worker/vitest.config.ts`).
- `pnpm build` runs `pnpm -r run build` to build `@inbox/worker` and `@inbox/plugin`. `@inbox/schema` has no `build` script.

The build produces `packages/worker/dist/worker.js` and `packages/plugin/dist/email-inbox.miloaplugin`.

## `setup-tag`, `migrate-body`, and `import-mail` Verification

`MILOA_API_URL` defaults to `https://api.miloa.io` in `scripts/setup.ts` and `scripts/migrate.ts`. When verifying `pnpm setup-tag` or `pnpm migrate-body`, always set `MILOA_API_URL` explicitly to a local or test environment URL and use test values for `MILOA_WORKSPACE_ID` and `MILOA_SETUP_TOKEN`.

- With no file argument, `pnpm setup-tag` looks up the `Email` tag by name by default. It creates the tag if absent and appends any missing fields by name.
- When optional `MILOA_TAG_ID` is set, `pnpm setup-tag` selects an existing tag by ID and fails if it is not found.
- During testing, run `pnpm setup-tag` twice and confirm the second run returns the same ID mapping without making write requests.
- After renaming the tag, fields, variants, or inline asset fields, pass the saved ID mapping file (for example, `pnpm setup-tag email-ids.json`) to verify by ID without making write requests.
- `pnpm migrate-body email-ids.json` runs a read-only preview without writing; pass `--apply` as the trailing argument (`pnpm migrate-body email-ids.json --apply`) to apply writes. Use a separate least-privilege test token for `MILOA_SETUP_TOKEN` (no tag-write permission needed) and verify only against a local or mock server.
- Test `pnpm import-mail` with synthetic mbox files, mock Microsoft identity/Graph servers, and fictional addresses. Unset `WORKER_URL` and `ADMIN_TOKEN` for offline mbox preview or Outlook preview without ledger checks. For online preview, `--apply`, and `--status`, use a local Worker or mock server with a test token. Do not register real apps, sign in to real Microsoft accounts, or fetch real mail.

## Verification and PR Workflow

- Run checks locally only for the files or packages you changed.
- Open a PR early to start review.
- Rely on CI on the latest commit as the shared full verification (`pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, and a non-empty `packages/plugin/dist/email-inbox.miloaplugin`). Do not repeat the same full suite locally unless needed.
- Never commit real config files, ID mappings, mail exports (such as `.mbox` files), or tokens such as `config.json`, `email-ids.json`, `.env*`, or `.dev.vars*`.
- Update `docs/worker-setup.md` together with changes to `Env` (`packages/worker/src/index.ts`), `packages/worker/wrangler.jsonc`, `packages/schema/src/config.ts`, `scripts/setup.ts`, `scripts/migrate-body.ts`, `scripts/migrate.ts`, or `scripts/legacy.ts`.
- Update `docs/import-mail.md` together with changes to `scripts/import-mail.ts`, `scripts/mbox.ts`, `scripts/outlook.ts`, `scripts/outlook-auth.ts`, `scripts/import.ts`, or `packages/schema/src/import.ts`.
- Do not deploy to or change a real Cloudflare account or miloa workspace without the user's approval. Verify with a local or test environment.
