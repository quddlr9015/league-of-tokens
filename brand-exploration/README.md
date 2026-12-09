# Brand exploration

Work for docs: the brand redesign brief (league-of-tokens-brand-brief.md). Nothing here replaces a production asset
until a direction is approved. The original look stays as the **Classic** skin.

## Step 1: app skins (in progress)

The panel takes a skin in Settings (App > Skin). Classic is `panel/style.css` and the original pictures, unchanged.
The new skins live in `panel/skins/`:

| Skin | Palette (brief §5) | Numbers | Shape |
|---|---|---|---|
| Pace | A, accent #B8F34A | Space Grotesk 700 | No boxes around usage, big numbers, first figure in the accent |
| Ember | B, accent #FF7548 | Inter 800 | Rounded cards, tinted tiles, active tab as a filled pill |
| Signal | C, accent #55D6BE | IBM Plex Mono 600 | Hairline outlines, figures in a ruled grid, chart in the accent |

All three share a near-black surface (#101114) and light surface (#F7F8FA), and the flat tier badges and medals in
`panel/skins/tiers` and `panel/skins/trophies` (drawn by `brand-exploration/tools/badges.cjs`). Tiers are told apart by outline
(ring, rounded square, solid plate) and module count, not by colour alone. Tier names and rules are unchanged.

In light mode each accent switches to a darker shade (#4D7C0F, #C2410C, #0F7F6C) so text on white keeps contrast.

## Not started

Symbols (30+), shortlist, trademark screening, share cards and the website: see the brief §1 steps 3 to 7.

## Files

- `research/ui-directions.png`: an image-generation sketch of the three directions, used as a reference only.
- `asset-licenses.md`: fonts and logos used by the skins.
