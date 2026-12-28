# League of Tokens for macOS, Windows and Linux

![League of Tokens](docs/cover.png)

**[Download at tokenmonster.app](https://tokenmonster.app)** or from the [latest release](https://github.com/quddlr9015/league-of-tokens/releases/latest): a notarized DMG for Apple silicon and Intel Macs, installers for Windows x64 and ARM, and an AppImage and a .deb for Linux x64 and ARM.

AI token usage, estimated cost and leaderboards in the menu bar (macOS) or the system tray (Windows, Linux). It began as the [League of Tokens Orca plugin](https://github.com/quddlr9015/ai-token-ranking), now discontinued, and shares its ranking server and accounts with the Herdr mod, so people on both appear on one leaderboard.

- **Menu bar / tray**: today's tokens, cost and this week's rank. Click it to open the panel under the icon. Right-click for Refresh, Reset window size, Open at login and Quit.
- **Window size**: drag the window's edges to make it taller or wider (up to the screen's height); it opens at that size next time.
- **Updates**: the app looks for a new release at start and every 6 hours, downloads it in the background and installs it when you quit. When one is ready, the tray menu offers Restart to update. Versions before 1.2.0 have no updater, so install a newer version once by hand.
- **Panel**: Usage, Ranking (people, countries and the world map, and private leagues) and Settings.
- **One machine, one count**: it reuses the machine id and log ledger of the Orca plugin and the Herdr mod, so running them side by side does not count usage twice.

## What it reads and what it sends

- **Reads, on your computer**: the AI tools' logs and the ids of commits you authored, to count tokens and commits; and the sign-ins of Claude Code (on a Mac, in the keychain, read with macOS's `security` tool) and Codex (`~/.codex/auth.json`), to ask Anthropic and OpenAI how much of your subscription limits is left. When Claude Code's sign-in has run out, the app runs `claude auth status`, at most once an hour, so that Claude Code renews it itself. Antigravity's limits come from its `agy` tool. Settings → General → **Check subscription limits** turns this off (`limits.rs`).
- **Reads while its window is open**: the names, files, start commands, processor use and memory of running programs, to show what each AI tool uses (`resources.rs`). None of it is kept or sent.
- **Sends to Anthropic and OpenAI**: each one's own sign-in, to its own address. The sign-ins and the limits never go to the ranking server.
- **Shows, only when you press Make report** in Settings, Log folders: the versions, how many logs were found where, and errors, for you to copy. It is not sent (`diagnostics` in `worker.rs`).
- **Sends to the ranking server** (`herdr-rank-api.kohanacloud.com`), every 10 minutes once you sign in: tokens per model and day, a random machine id, and hashes of commit ids; with **Share commit counts** off, no commits at all. The server notes the country of the upload. Prompts, code, file names and paths are never sent (`upload` in `worker.rs`).
- **Gets from the ranking server, signed in or not**: the price table, the leaderboards and which sign-ins it offers. Updates come from this repository's releases.
- **Public once you sign in**: your name, picture and totals on the leaderboards, until you turn off **Show me on the leaderboard**.

If the Herdr mod is signed in on this computer, the app uses that account. The [privacy policy](https://tokenmonster.app/privacy) covers the server.

## How it is built

A [Tauri](https://tauri.app) app in Rust, showing the panel in the system's web view (WebKit on macOS and Linux, WebView2 on Windows).

- `engine/` reads the AI tools' logs (Claude Code and Cowork, Codex, OpenCode, Gemini CLI, Qwen Code and Aside) and git history, totals them per day of this computer's time zone (`scan.rs`) and prices them with the server's table (`pricing.rs`). `cargo run --release --bin lot-scan` prints one scan as JSON.
  What was read is kept in a ledger, as Claude Code deletes its logs after a month. A copy is taken once a day, and a damaged ledger is put aside (`ledger.damaged.json`) and continued from the copy.
  Claude Code is read from `~/.claude`, the folders `CLAUDE_CONFIG_DIR` names, `~/.claude-*` and Orca's extra Claude accounts; Codex from `~/.codex`, the folders `CODEX_HOME` names, `~/.codex-*` and Orca's extra Codex accounts. A folder reached by more than one of these, as Orca's main account is through a link to `~/.codex`, is read once. Herdr runs Claude Code and Codex with their usual folders.
- `src-tauri/` is the app: the tray and the window (`main.rs`), and the worker (`worker.rs`), which scans, uploads day totals to the ranking server, keeps the menu bar text current and answers the panel. Each scan runs in a short-lived copy of the app (`--scan`), so the memory it needs is given back when it ends. Settings are a JSON file in the app's data folder; the session is in the system's key store.
- `panel/` is the window's page, from the Orca plugin. `npm run build` copies it to `build/panel` with `app/bridge.js`, which gives it the `orca` object it was written against, and `app/theme.css`, Orca's theme variables in light and dark.

Versions up to 1.6.1 were an Electron app. They update to this one: the release carries their update files (`latest*.yml`) pointing at this app's files. Settings and the log ledger carry over; on Windows the session does too and the old installation is removed (`src-tauri/windows/hooks.nsh`), while on macOS and Linux people sign in once more. On macOS the program keeps the Electron versions' name, `League of Tokens` (`src-tauri/tauri.macos.conf.json`): Squirrel, their updater, renames the app to its program's name.

## Develop

```sh
npm install
npm start                                                   # build and run
APPLE_KEYCHAIN_PROFILE=<notarytool profile> scripts/release-mac.sh   # signed and notarized Mac files in dist/
```

Building needs Rust and Node.js, and on Linux the libraries in `.github/workflows/release.yml`.

To release: set the version in `package.json`, run `scripts/release-mac.sh`, push a `v*` tag and create its release with the files from `dist/` (DMGs, ZIPs, `.app.tar.gz` and their `.sig`). The tag builds the Windows installers and the Linux AppImages and .debs (`.github/workflows/release.yml`), attaches them, and then writes the update files: `latest.json` for this app and `latest*.yml` for the Electron versions. Updates are signed with the key whose public half is in `src-tauri/tauri.conf.json`; the workflow reads the private key from the `TAURI_SIGNING_PRIVATE_KEY` secret.

On Linux the tray icon needs a desktop with a system tray: KDE, Xfce and Cinnamon have one, and GNOME needs the AppIndicator extension (installed by default on Ubuntu). Linux trays open a menu instead of the window, so the window opens from Open League of Tokens and appears at the top right of the screen.
