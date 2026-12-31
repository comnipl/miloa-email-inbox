# Plugin Setup

This guide explains how to build or download the `Email Inbox` miloa view plugin, install and configure it in a miloa workspace, and update or remove it later.

The plugin reads and organizes email entries stored under the `Email` tag. It does not send, reply to, or forward email. Set up the `Email` tag and Cloudflare Email Worker first by following [docs/worker-setup.md](worker-setup.md).

## What you need

- A miloa workspace with the `Email` tag created (see [docs/worker-setup.md](worker-setup.md#1-create-the-email-tag)).
- Permission to manage plugins in miloa:
  - **Workspace without roles:** Workspace owner.
  - **Workspace with roles:** **Manage Plugins** and read access to every tag, view, and entry.
- The `email-inbox.miloaplugin` package file.

## Get the plugin package

### From GitHub Releases

When a GitHub Release is published, [.github/workflows/plugin-release.yml](../.github/workflows/plugin-release.yml) builds the plugin and attaches `email-inbox.miloaplugin` to that release automatically (it runs only on the `published` release event).

No GitHub Release has been published yet. Until one is available, build the package locally.

### Build locally

Enter the Nix development shell (or use Node 24 and pnpm via Corepack) and build `@inbox/plugin` from the repository root:

```bash
nix develop
pnpm install --frozen-lockfile
pnpm --filter @inbox/plugin build
```

The build writes the package to `packages/plugin/dist/email-inbox.miloaplugin`.

## Permissions

The plugin manifest (`packages/plugin/manifest.json`) requests the permissions below.

| Permission | What the plugin uses it for |
| --- | --- |
| `entries:read` | List emails and threads, search and filter mail, show unread counts, and watch for new or changed emails. |
| `entries:write` | Mark emails read or unread, star or unstar, archive or move back to Inbox, add or remove tags, and delete emails. |
| `tags:read` | Find the `Email` tag and verify its 22 fields, and list other tags so you can apply them as labels. |
| `files:read` | Read `Text Body` files, `HTML Body` files, `Inline Assets` (`cid:` images), and attachment names and sizes. Required to display both plain-text and HTML emails. |
| `ui:navigate` | Open the underlying miloa entry when you select **Open entry** or inspect an email that cannot be shown. |
| `ui:download` | Download attachments and original `.eml` files (**Download original**). |
| `ui:open_url` | Open `http`, `https`, `mailto`, and `tel` links from plain-text and HTML emails outside miloa. |
| `external_images: ["*"]` | Load remote `https:` images referenced by HTML emails. |

Important permission notes:

- **Workspace-wide write scope:** `entries:write` cannot be restricted to the `Email` tag. Approving it grants the plugin write access (create, update, and delete) to entries across the entire workspace.
- **External images and open tracking:** `external_images: ["*"]` allows remote image hosts to see a viewer's IP address and when an email was opened. External images are on by default in the view settings, and you can turn them off per view with **Show external images**.

## Setup

### 1. Upload and install the plugin

1. In miloa, open **Settings > Plugins**.
2. Under **Available plugins**, select **Upload plugin** and choose `email-inbox.miloaplugin`.
3. Find **Email Inbox** in the list and select **Install**.
4. Review the requested permissions and select **Approve & install**.

### 2. Create and configure an Email Inbox view

1. In the sidebar under **Views**, select **+** and choose **New View**.
2. Enter a view name (for example, `Email Inbox`).
3. Under **View Type > Plugins**, select **Email Inbox**.
4. Configure **Plugin Settings** (**Email Inbox Settings**):
   - **Email tag:** Choose your `Email` tag. If only one tag in the workspace is named `Email`, it is selected automatically.
     - The plugin checks [all 22 fields](../packages/schema/email-tag.json) and their types, including the `Direction` variants and `Inline Assets` subfields.
     - When valid, the status reads *"All 22 fields found. You can rename them later without breaking this view."* After you save the view, it stores the tag, field, and variant IDs, so renaming them later keeps working. Deleting one of the 22 fields or changing its type breaks the view until fixed.
   - **Default list:** Choose **Threads** (default) or **Messages**.
   - **Show external images:** On by default. Turn this off to block remote images in HTML emails so senders cannot use them to detect when you open an email (embedded `cid:` inline images still render).
5. Select **Create**.

To change these settings later, right-click the view in the sidebar and choose **View Settings** (or select the settings icon next to the view title), adjust the options, and select **Save**.

## Using the inbox

- **No sending or replying:** The view is for reading and organizing imported mail only.
- **Folders and accounts:** Switch between **Inbox**, **Starred**, **Sent**, **Archive**, and **All Mail** from the mailbox menu, and filter by **All accounts** or an individual account. **Sent** lists outbound mail [imported from another mailbox](import-mail.md), archived or not, and shows recipients instead of senders. The inbox does not send mail or capture mail you send elsewhere later. **Archive** lists every archived email, including archived sent mail. Change **Default list** in the view settings to list threads or single messages.
- **Read state and plain-text display:** Plain-text emails are loaded from `Text Body` (up to 64 KiB). The plugin ignores the entry body, which is reserved for your notes. Both plain-text and HTML emails require `files:read`. Opening an email marks it as read only after its body becomes readable. This happens once `Text Body` finishes loading with non-empty text for plain-text mail, or once `HTML Body` finishes rendering for HTML mail. If `files:read` is missing (**File read permission required**), if `Text Body` is absent or empty (**No plain text available**), or if loading fails (**Couldn’t load plain text** / **Couldn’t show the HTML version** with **Try again**, and **Show plain text** when an HTML email also has `Text Body`), the email stays unread until a retry or view switch succeeds. In a thread, only the latest message starts expanded. Older messages are marked read when you expand them and their body finishes loading.
- **Per-message actions:** For HTML mail, **More email actions** lets you switch between **Show as plain text** and **Show HTML**. The menu also offers **Mark as unread**, **Open entry**, **Download original** (when `Raw EML` is attached), and **Delete this email**.
- **Thread actions:** In **Threads** mode, actions (archive / **Move to Inbox**, delete, mark read or unread, star or unstar, and tag changes) apply to all emails in the thread within the view’s filter, **including archived ones**. Archiving shows a brief **Undo** button.
- **Deletion and attachments:** The toolbar asks for confirmation before deleting a thread. Choose **Delete this email** in a message’s menu to delete only that message. Stored files (`Text Body`, `HTML Body`, inline images, attachments, and `Raw EML`) remain in workspace storage.
- **Subjects and entry titles:** The message list, reading pane, delete confirmations, and **Subject** search read the `Subject` field rather than the entry title. Changing the `Email` tag's title template or editing entry titles in miloa does not affect subject display or **Subject** search.
- **Search and filters:**
  - Select **Search** or **Filter emails** in the toolbar, or press `/`.
  - By default, **Search in** searches **Subject**, **Sender** (`From Name` and `From Address`), and **Beginning of email** (`Snippet`, an excerpt of up to 1 KiB).
  - **Recipients** (`To` and `Cc`) is slower and off by default. Select it explicitly in **Search in** when you need it.
  - Narrow results with **All accounts** (account picker), **Has attachment**, **Unread**, **Starred**, and **Any time** (**From** / **Through** date range).
  - Search scans from newest to oldest in batches. When older mail has not been scanned yet, select **Keep searching** to continue.

### Keyboard shortcuts

Shortcuts other than `Esc` are inactive while typing in an input, and all shortcuts pause while a dialog or menu is open.

| Key | Action |
| --- | --- |
| `J` | Move to the next email or thread (opens it unless selecting multiple) |
| `K` | Move to the previous email or thread (opens it unless selecting multiple) |
| `E` | Archive the selected or current email or thread |
| `#` | Delete the selected or current email or thread (asks for confirmation) |
| `S` | Star or unstar the selected or current email or thread |
| `U` | Mark the selected or current email or thread as unread |
| `X` | Select or deselect the current email or thread (starts bulk selection) |
| `/` | Open search |
| `Esc` | Clear selection, close search, or close the reading pane |

## Operating the plugin

### Update the plugin

If your view has a 20- or 21-field mapping, follow the upgrade order below before uploading the plugin.

1. Download the new `email-inbox.miloaplugin` from a published GitHub Release, or pull and rebuild locally:

   ```bash
   git pull
   pnpm install --frozen-lockfile
   pnpm --filter @inbox/plugin build
   ```

2. In miloa, open **Settings > Plugins**, select **Upload plugin**, and upload the new `email-inbox.miloaplugin`. Uploading a package with the same ID (`email-inbox`) replaces it in place while keeping existing views and saved settings.
3. If the update requests new permissions, miloa prompts you to review them (and shows a **New permissions** badge with **Review** in **Settings > Plugins** and a banner in the view). Review the changes and select **Approve** if you trust them.

If you have an existing Email Inbox view saved with an older 20- or 21-field mapping:

1. First update the `Email` tag (`Text Body`, plus `Subject` if upgrading from 20 fields), upload the 22-field `EMAIL_IDS`, and deploy the updated Worker (see [Update the Worker](worker-setup.md#update-the-worker)).
2. Upload the updated `email-inbox.miloaplugin` package as above.
3. Create a new Email Inbox view (see [Create and configure an Email Inbox view](#2-create-and-configure-an-email-inbox-view)) to save all 22 field IDs, then delete the old view. Older 20- or 21-field view settings are invalid because saved ID mappings are validated strictly against all 22 fields.
4. Migrate legacy entry bodies into `Text Body` (see [Migrate legacy entry bodies](worker-setup.md#migrate-legacy-entry-bodies)). After the plugin update, plain text is unavailable for older emails until migration. HTML emails still render `HTML Body`. Selecting **Show as plain text** displays **No plain text available**. Entries imported before `Subject` existed are not backfilled and continue to appear as `(No Subject)` and will not match **Subject** search unless `Subject` is populated.

### Stop using the plugin

1. In miloa, open **Settings > Plugins**.
2. On the **Email Inbox** row, select **Uninstall** and confirm. Views using the plugin stop working for everyone until it is installed again. Saved view settings and email entries are kept.
3. (Optional) Once uninstalled, select **Delete** on the **Email Inbox** row to remove the uploaded package from the workspace.
4. (Optional) Delete any Email Inbox views from the sidebar menu (**Delete View**) or from **View Settings > Delete**.

Existing entries with the `Email` tag remain in miloa and can still be read as normal entries. To also stop receiving new mail, follow [Stop using the Worker](worker-setup.md#stop-using-the-worker).
