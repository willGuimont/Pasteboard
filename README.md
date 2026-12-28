# Pasteboard for Obsidian

A persistent, Markdown-backed **pasteboard and living margin** for writing essays, reviews, and research in Obsidian.

> [!WARNING]
> This project was mostly vibe coded. Use at your own risks.

Inspired by Scott Jenson's talk [*"Are we really going to use the same Desktop UX forever?"*](https://www.youtube.com/watch?v=V7AfAcQwLW0) ([media.ccc.de](https://media.ccc.de/v/kde2026-7-are_we_really_going_to_use_the_same_desktop_ux_forever)) on associative working memory & provenance, as well as editorial layout pasteboards, **Pasteboard** replaces the messy "scratch dump at the bottom of the file" with a dedicated sidebar where quotes, paintings/images, rough bullets, and block-anchored margin comments live beside your draft — complete with where & when you found them.

## Core Features

- **Real Markdown + Obsidian Properties:** Every fragment is saved as a normal `.md` file in a configurable folder (default: `Pasteboard/`) with native YAML Properties (`created`, `source`, `source_url`, `source_context`, `targets`, `shelves`, `status`, `used_in`, `order`). Everything is searchable, syncable, and works with Backlinks & Properties.
- **Per-Note View + Pinning (like Local Graph):** Automatically follows your active note. Click **Pin** to keep one essay's pasteboard open while browsing other notes to harvest quotes.
- **Living Margin with Native Block IDs:** Anchor comments, ideas, or supporting quotes directly to a specific paragraph (`[[My Essay#^p7k2m9]]`) or heading (`[[My Essay#Act II]]`). Rewriting or moving the paragraph never breaks the anchor, and subtle clickable `¶` markers appear in the editor.
- **Standalone Project Shelves & Inbox:** Switch effortlessly between **Note**, **Inbox** (unassigned finds), named **Project Shelves** (e.g., `Film Reviews`), and **All** (chronological timeline with search). One fragment can belong to multiple notes or shelves without duplicating the file.
- **Rendered Markdown + Inline Editing:** Cards render full Obsidian Markdown (images/paintings, blockquotes, links, callouts). Double-click or hit edit to edit inline, including pasting images directly into a card.
- **Effortless Paste & Drag-and-Drop:**
  - Press `Cmd/Ctrl+V` when the pane is focused, drag from your browser/OS/Obsidian File Explorer, or right-click selected text to clip or add a margin note.
  - Drag cards to reorder them, drag directly into the editor, or click **Insert** (`Shift+click` to include a source citation).
  - Cards stay active until **you** check them off manually — and checked-off fragments stay safely in your Pasteboard folder inside a collapsible *"Checked off"* drawer.

## Install from Git

```bash
git clone <your-repo-url> obsidian-pasteboard
cd obsidian-pasteboard
npm install
npm run build
```

Then link or copy the built plugin into your vault:

### Option A: Symlink (best for local development on one machine)

**macOS / Linux:**
```bash
mkdir -p "/path/to/YourVault/.obsidian/plugins"
ln -s "$(pwd)" "/path/to/YourVault/.obsidian/plugins/pasteboard"
```

**Windows (PowerShell as Administrator or with Developer Mode enabled):**
```powershell
New-Item -ItemType Directory -Force -Path "C:\path\to\YourVault\.obsidian\plugins"
New-Item -ItemType SymbolicLink -Path "C:\path\to\YourVault\.obsidian\plugins\pasteboard" -Target (Get-Location)
```

### Option B: Copy files / One-command deploy (recommended if you sync your vault across devices)

```bash
# One-off deploy:
OBSIDIAN_VAULT="/path/to/YourVault" npm run deploy

# Or save your vault path once in .env.local (gitignored):
echo 'OBSIDIAN_VAULT="/path/to/YourVault"' > .env.local
npm run deploy
```

*(Manually, you can also copy `manifest.json`, `main.js`, and `styles.css` into `<YourVault>/.obsidian/plugins/pasteboard/`.)*

Finally, in Obsidian:
1. Open **Settings → Community plugins**, click **Reload plugins**, and enable **Pasteboard**.
2. Click the clipboard ribbon icon (or run **Pasteboard: Open Pasteboard sidebar**) to open the side pane.

---

## Auto-Installing Across Multiple Obsidian Devices

Because symlinks point to a local folder on a single machine, they will not work across devices. You have two clean ways to keep Pasteboard installed automatically across all your Obsidian installs (desktop & mobile):

### 1. Via Vault Sync (Obsidian Sync, iCloud, Syncthing, or Git) — *Simplest*
1. Use **Option B** above to copy `manifest.json`, `main.js`, and `styles.css` directly into `<YourVault>/.obsidian/plugins/pasteboard/` (instead of symlinking).
2. Make sure plugin syncing is enabled:
   - **Obsidian Sync:** **Settings → Sync → Vault configuration sync** → enable **Installed community plugins** and **Active community plugin list**.
   - **iCloud / Syncthing / Git:** Ensure the `.obsidian/plugins/` directory is included in sync.
3. Pasteboard will automatically appear and stay updated on every other device (including iOS/Android) whenever you copy a new build into that folder.

### 2. Via BRAT (Auto-updates directly from GitHub) — *Best for GitHub Releases*
If you host this repo on GitHub and want Obsidian to pull updates automatically across devices/vaults:
1. Publish a GitHub Release tagged with the version in `manifest.json` (e.g., `0.1.0`) and attach `manifest.json`, `main.js`, and `styles.css` as release assets.
2. Install the **BRAT** (*Beta Reviewers Auto-update Tester*) community plugin in Obsidian.
3. In BRAT settings, click **Add Beta plugin** and enter your GitHub repository URL (`https://github.com/<user>/<repo>`).
4. Enable **Auto-update plugins at startup** in BRAT. (If you sync `.obsidian/plugins/` across devices, BRAT and its plugin list will carry over too.)

---

## Development

```bash
npm run dev       # Watch mode (auto-rebuilds main.js)
npm run typecheck # TypeScript check
npm test          # Run unit tests
npm run build     # Production build
```
