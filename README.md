# Seafile Vault Sync (Personal)

Personal fork of [Seafile Vault Sync](https://github.com/grissspy/obsidian-seafile-sync) by grissspy, under the [MIT license](LICENSE). See the [upstream guide](UPSTREAM.md) for shared features.

## Install with BRAT

1. Create an empty local vault. On iOS leave iCloud off for this vault.
2. Install and enable BRAT from Community plugins. Add `delete-yourself-today/obsidian-seafile-sync`, choose **Latest**, and enable **Seafile Vault Sync (Personal)**. Keep other sync engines off for this local vault.
3. Sign in to your Seafile server. Set the folder relative to the library and select the library. Check both before starting sync.
4. Run **Sync now** and keep Obsidian open until it finishes. Verify notes and attachments before enabling writes.

## Upgrading from 1.5.1

Each vault syncs with one library and an optional subfolder. Existing single-library settings and sync history carry over. If a vault has extra mappings, the plugin stops before syncing. Use 1.5.1 to move those folders into separate vaults before removing their mappings.

Settings profiles, public link creation and donation links have been removed. Drawing files still sync. With the default conflict policy, concurrent Excalidraw edits use conflict copies instead of automatic merging.

## Fork behavior

- **Download only** starts enabled. It downloads missing files and updates previously synced, unchanged files. Local edits stay local. Local deletions download again and remote deletions leave a local copy. Start with an empty vault to establish the baseline. Use a read-only library share for server-enforced protection.
- To test two-way sync, use a disposable library first. Turning off **Download only** can upload local edits. New vaults allow up to five file deletions per sync across both directions. Six or more require confirmation. Upgrades keep your saved threshold. Under **Conflicts and safety**, set **Ask before deleting more than N files** to 0 to always ask.
- Empty folder sync starts off. The plugin never issues recursive server folder deletes. Empty directories can remain after a rename or deletion.
- This plugin excludes its own directory, even when settings sync is enabled. BRAT manages updates. The plugin ID differs from upstream.
- The engine rechecks local bytes after transfers, recovers interrupted state replacements, and stops on unreadable state. Remote version checks and writes are separate requests. Let one device finish before editing the same note elsewhere.
- A missing remote subfolder stops an established sync before any deletions. Only an initial two-way sync can create it.
- Temporary failures trigger a fresh sync after 10, 20, 40 and 80 seconds. Postponed deletions stay pending.

## Live library updates

With automatic sync enabled, **When to sync → Live library updates** listens for Seafile library changes while Obsidian is visible. This is on by default for HTTPS servers. Set **Check the server every N seconds** above zero. The plugin connects to `/notification` on the same server, requests temporary per-library tokens, and groups events for half a second before running the regular sync engine. It never sends the account token through the socket.

With a connected socket, the plugin skips polls for five minutes after each check. If the connection fails, it resumes the configured polling interval and retries with backoff. Keep the periodic sync enabled as another fallback. The log shows WebSocket subscription attempts and `sync (notification)`. Turn off **Live library updates** to use polling alone.

Returning to the foreground triggers a catch-up when **When the app returns to the foreground** is enabled. Local uploads use **N seconds after an edit** (3 seconds for new installs, 0 to disable). Existing settings are preserved. After an edit, the plugin compares the saved bytes with the last synced hash, even immediately after a download. Unchanged files require no round trip on this check. Sign out before changing the server URL.

## Development

Use Node 22 or later. Run `npm ci`, `npm test`, and `npm run build`. Branch pushes and pull requests run the unit tests, TypeScript checks and build. Releases repeat those checks on the tagged code before publishing.

Use **Actions → E2E (real Obsidian) → Run workflow** to test desktop Obsidian against a mock server on Linux, Windows and macOS. This manual suite runs independently of releases. Test significant changes on an iPhone, including edits immediately after a download and sync after returning to the foreground.

Run `npm run release` from a clean main branch for a patch or pass an explicit version with `npm run release -- 1.5.0`. This checks the build, updates version files, and pushes the release commit and matching tag together. GitHub Actions publishes main.js, manifest.json and styles.css.

If a tag push misses its workflow, use **Actions → Release → Run workflow** on main and enter the existing numeric tag. The job builds that exact tag and verifies its manifest before publishing.
