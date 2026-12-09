# Brand exploration

Work for docs: the brand redesign brief (league-of-tokens-brand-brief.md). Nothing here replaces a production asset
until a direction is approved. The original look stays as the **Classic** skin.

## Step 1: app skins (in progress)

The panel takes a skin in Settings (App > Skin). Classic is `panel/style.css` and the original pictures, unchanged.
The new skins live in `panel/skins/`:

| Skin | Palette (brief §5) | Numbers | Shape |
|---|---|---|---|
| Pace | A, accent #B8F34A | Space Grotesk 700 | No boxes around usage, big numbers, first figure in the accent |

Ember (palette B) and Signal (palette C) were tried and taken out: they changed colours and type over the same screens,
and new skins are to change the concept itself.

Pace has a near-black surface (#101114) and light surface (#F7F8FA), and the flat tier badges and medals in
`panel/skins/tiers` and `panel/skins/trophies` (drawn by `brand-exploration/tools/badges.cjs`). Tiers are told apart by outline
(ring, rounded square, solid plate) and module count, not by colour alone. Tier names and rules are unchanged.

In light mode bars and buttons keep a bright lime (#A3E635) with dark text on them, and text in the accent turns green
(#3B8C00) so it keeps contrast on white.

## Not started

Symbols (30+), shortlist, trademark screening, share cards and the website: see the brief §1 steps 3 to 7.

## Files

- `research/ui-directions.png`: an image-generation sketch of the three directions, used as a reference only.
- `asset-licenses.md`: fonts and logos used by the skins.
