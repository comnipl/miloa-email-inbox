# miloa-email-inbox

miloa-email-inbox ingests emails into miloa through a Cloudflare Email Worker and displays them in a miloa View Plugin.

Phase 1 is under active development and cannot be installed or used yet. Email ingestion, MIME parsing, and the inbox UI are not complete.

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
