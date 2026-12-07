# AI Token Ranking for macOS and Windows

AI token usage, estimated cost and leaderboards in the menu bar (macOS) or the system tray (Windows). It is the [AI Token Ranking](../ai-token-ranking) Orca plugin as a standalone app: the same panel, the same log scanning, and the same ranking server and accounts as the Orca plugin and the Herdr mod, so people on all three appear on one leaderboard.

- **Menu bar / tray**: today's tokens, cost and this week's rank. Click it to open the panel under the icon. Right-click for Refresh, Open at login and Quit.
- **Panel**: Usage, Ranking (people, countries and the world map) and Settings, exactly as in Orca.
- **One machine, one count**: it reuses the machine id and log ledger of the Orca plugin and the Herdr mod, so running them side by side does not count usage twice.

## How it is built

The app has no copy of the plugin. `npm run build` bundles the plugin's worker (`../ai-token-ranking/src/worker.ts`) and copies its panel into `build/`:

- `app/main.cjs` creates the tray and the window and stands in for Orca: storage and secrets (encrypted with the OS key store), the status bar item (menu bar text and tooltip) and notifications.
- `app/worker-host.cjs` runs the worker in an Electron utility process, as Orca does, so reading large logs never blocks the window.
- `app/preload.cjs` gives the panel the `orca` object it expects. `app/theme.css` supplies Orca's theme variables in light and dark.

## Develop

```sh
npm install
npm start                                   # build and run
npm run dist -- --mac dmg --arm64           # signed with the Developer ID in the keychain
npm run dist -- --win zip --x64             # Windows build (NSIS needs a Windows or x64 host)
node scripts/icons.mjs app                  # redraw the tray icons
```
