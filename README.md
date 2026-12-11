# DMZ FOB Tracker

A Windows desktop dashboard for your Modern Warfare 4 DMZ Forward Operating Base:
materials in your stash, cash, DMZ level, and all 34 FOB upgrade tiers, with what
you can build now, what to bring home next, and what is safe to sell.

## How it syncs

Activision does not expose DMZ stash or FOB data through any account API, so the
tracker reads it off your screen instead:

1. Open your Stash or a FOB upgrade screen in game and leave it up for a few seconds.
2. Auto-scan (on by default) looks at the game's monitor every few seconds and
   reads any screen that holds still, using offline OCR.
3. Item counts, cash and DMZ level go straight into the tracker. Every scan is
   listed on the Sync page and can be undone.

It only looks at pixels, the same as a screenshot. It never reads game memory,
injects anything, or touches game files. Nothing leaves your PC.

The whole monitor is captured, so fullscreen works. If Windows hands back a
black frame for exclusive fullscreen, switch the game to Fullscreen Borderless.
The sidebar and the Sync page show every automatic capture as it happens, and
**Open auto-scan log** shows a line per capture for troubleshooting.

Other ways to feed it: the hotkey (`Ctrl+Shift+F9`) forces a read, **Paste
screenshot** (`Win+Shift+S`, then `Ctrl+V` in the app), dropping an image file
on the Sync page, or editing counts by hand in Inventory.

### Limits

- Item names must be visible as text. An icon-only grid cannot be read.
- Auto-scan ignores captures of the tracker's own window.
- A scan replaces the count of each item it sees, so a stash split across
  several pages needs every page shown.
- Built upgrade tiers are not detected from the screen. Tick them once on the
  FOB upgrades page; after that use **Mark built**, which also spends the materials.
- The scanner was tuned on mock screens, not real MW4 captures. If a real
  screen reads badly, the Sync page shows the raw text it saw, which is what is
  needed to tune it.

## Install

Download the installer from the latest **Build Windows app** run under the
repository's Actions tab (artifact `DMZ-FOB-Tracker-windows`), or build it:

```bash
npm ci
```

```bash
npm run dist
```

The installer and a portable `.exe` land in `dist/`. Run from source with `npm start`.
The build is unsigned, so Windows SmartScreen will ask for confirmation on first run.

## Data

Upgrade costs live in `src/shared/gamedata.json` and are community-sourced.
**Sync > Edit upgrade costs** creates an editable copy in the app's data folder
that overrides the bundled one, for when a patch changes costs.

Your progress is stored in `%APPDATA%\DMZ FOB Tracker\state.json`. Use
**Export backup** / **Import backup** to move it.

## Development

```bash
npm test
```

- `src/shared/parse.js` turns OCR words into item counts, cash and level.
- `src/renderer/calc.js` holds the progress maths.
- `src/main/` is the Electron shell: capture, hotkey, OCR worker, storage.

Not affiliated with or endorsed by Activision.
