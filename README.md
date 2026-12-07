# League of Tokens for macOS, Windows and Linux

![League of Tokens](docs/cover.png)

**[Download at leagueoftokens.kohanacloud.com](https://leagueoftokens.kohanacloud.com)** or from the [latest release](https://github.com/quddlr9015/league-of-tokens/releases/latest): a notarized DMG for Apple silicon and Intel Macs, installers for Windows x64 and ARM, and an AppImage and a .deb for Linux x64 and ARM.

AI token usage, estimated cost and leaderboards in the menu bar (macOS) or the system tray (Windows, Linux). It is the [League of Tokens Orca plugin](https://github.com/quddlr9015/ai-token-ranking) (formerly AI Token Ranking) as a standalone app: the same panel, the same log scanning, and the same ranking server and accounts as the Orca plugin and the Herdr mod, so people on all three appear on one leaderboard.

- **Menu bar / tray**: today's tokens, cost and this week's rank. Click it to open the panel under the icon. Right-click for Refresh, Reset window size, Open at login and Quit.
- **Window size**: drag the window's edges to make it taller or wider (up to the screen's height); it opens at that size next time.
- **Updates**: the app looks for a new release at start and every 6 hours, downloads it in the background and installs it when you quit. When one is ready, the tray menu offers Restart to update. On Linux the AppImage updates itself and the .deb asks for your password to install. Versions before 1.2.0 have no updater, so install 1.2.0 once by hand.
- **Panel**: Record, Ranking (people, countries and the world map, and private leagues) and Settings, exactly as in Orca.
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
APPLE_KEYCHAIN_PROFILE=<notarytool profile> npm run dist -- --mac dmg --arm64 --x64   # signed and notarized
npm run dist -- --win zip --x64             # Windows zip; the installer is built by .github/workflows/windows.yml
```

The macOS build is signed with the Developer ID certificate in the keychain and notarized with a `notarytool` keychain profile (`xcrun notarytool store-credentials`). Pushing a `v*` tag builds the Windows installer on a Windows runner and the Linux AppImage and .deb on Linux runners (`.github/workflows/linux.yml`), and attaches them to that release.

A release has to carry the update files, or installed apps do not see it: attach the Mac DMGs, ZIPs, block maps and `latest-mac.yml` from `dist/` when creating the release. The workflows add `latest.yml` and `latest-linux*.yml` themselves.

On Linux the tray icon needs a desktop with a system tray: KDE, Xfce and Cinnamon have one, and GNOME needs the AppIndicator extension (installed by default on Ubuntu). Linux trays open a menu instead of the window, so the window opens from Open League of Tokens and appears at the top right of the screen.
