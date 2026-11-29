# Developer Guide

Everything a contributor or maintainer needs to know: local setup, project structure, icon generation, adding new parsers, running tests, and how releases work.

> **Contributors and agents:** read [AGENTS.md](AGENTS.md) first. It has the rules, including the one that versions and tags are automatic and must never be edited or pushed by hand.

---

## Table of contents

- [Prerequisites](#prerequisites)
- [Local setup](#local-setup)
- [Project structure](#project-structure)
- [Stack](#stack)
- [NPM scripts](#npm-scripts)
- [Generating icons](#generating-icons)
- [Running tests](#running-tests)
- [Adding a new parser source](#adding-a-new-parser-source)
- [Releases and versioning](#releases-and-versioning)
- [How the release workflow works](#how-the-release-workflow-works)

---

## Prerequisites

| Tool | Minimum version | Purpose |
|------|----------------|---------|
| [Node.js](https://nodejs.org/) | 18 | Build tooling and tests |
| [Python](https://www.python.org/) | 3.8 | Icon generation (one-time) |
| [Pillow](https://pillow.readthedocs.io/) | any recent | Icon generation (one-time) |
| [Git](https://git-scm.com/) | any | Version control |
| Chrome or Chromium | any recent | Loading and testing the extension |

Install Pillow once:

```bash
pip install pillow
```

---

## Local setup

```bash
# Clone the repo
git clone https://github.com/thefznkhan/KeepShelf.git
cd KeepShelf

# Install Node dev dependencies
npm install

# Generate icons from icons/icon.png  (first time only, or after changing the icon)
node scripts/generate-icons.mjs

# Build the extension into dist/
npm run build
```

Load into Chrome:

1. Go to `chrome://extensions`
2. Enable **Developer mode** (toggle, top right)
3. Click **Load unpacked**
4. Select the repo root (the folder that contains `manifest.json`)
5. Pin KeepShelf to your toolbar

After any source change, run `npm run build` (or keep `npm run watch` running), then click **Reload** on the extension card.

---

## Project structure

```
KeepShelf/
├── .github/
│   └── workflows/
│       ├── release.yml            # Automatic: test, bump version, tag, build, publish
│       └── release-manual-tag.yml # Fallback only: release from a hand-pushed tag
├── src/
│   ├── background/
│   │   ├── main.ts            # Service worker: message routing, storage, Keep sync, context menus, shortcut
│   │   ├── badge.ts           # Toolbar badge: "+" detectable page, "✓" already saved
│   │   └── trakt.ts           # Trakt connection: PKCE sign-in, token refresh, sending changes, recording what was sent
│   ├── content/
│   │   └── main.ts            # Answers getPageData by running the matching site parser on demand
│   ├── popup/
│   │   ├── popup.html         # Extension popup markup
│   │   ├── styles/            # Popup styles, one file per area, joined in name order into dist/popup.css
│   │   │                      #   (00-tokens.css holds the colours, light and dark, and the @font-face rules)
│   │   ├── fonts/             # Bundled .woff2 fonts: Geist, and the Material Symbols Rounded subset
│   │   ├── icon-names.txt     # Every icon name the popup uses; the icon font is cut down to these
│   │   ├── popup.ts           # Shelf UI, settings, tab/link/note input, undo toast
│   │   ├── stats-view.ts      # Stats dashboard charts
│   │   └── tag-picker.ts      # Scrollable tag filter dropdown
│   └── shared/
│       ├── types.ts           # SavedItem, ParsedMedia, MessageAction, MessageResponse
│       ├── storage.ts         # chrome.storage.local CRUD + dedupe logic
│       ├── user-data.ts       # Status, tags, rating, progress rules (buildUserPatch, import cleaning)
│       ├── fuzzy.ts           # Near-duplicate detection and merging
│       ├── random-pick.ts     # "Pick something for me"
│       ├── pick-filters.ts    # Filters for the suggestion: type, length, genre (pure)
│       ├── stats.ts           # Stats dashboard numbers
│       ├── tag-filter.ts      # Groups tags for the filter dropdown
│       ├── undo.ts            # Snapshots of items for the Undo toast
│       ├── seasons.ts         # Season-by-season progress (pure helpers)
│       ├── status-view.ts     # Status filters (Not watched, ...), the default view and what it hides (pure)
│       ├── reminders.ts       # Release reminders: due dates, refresh rules, notification text (pure)
│       ├── coming-up.ts       # Coming up screen: what airs or releases soon, grouped by day (pure)
│       ├── episode-ratings.ts # Episode ratings grid: cleaning TMDB seasons, rating bands, grid layout, averages (pure)
│       ├── tmdb-search.ts     # Search TMDB from the search box: result cleaning, anime guess, franchise matching, on-shelf check (pure)
│       ├── trailer.ts         # Picks which TMDB video becomes a title's trailer link (pure)
│       ├── csv.ts             # Writing CSV: quoting, spreadsheet-formula guard, local dates (pure)
│       ├── letterboxd-export.ts  # The Letterboxd export: films, watched and watchlist files (pure)
│       ├── new-seasons.ts     # Finished series with a season you haven't watched: out, airing, dated or announced (pure)
│       ├── trakt-auth.ts      # Trakt sign-in helpers: PKCE verifier and challenge, URLs, token bodies (pure)
│       ├── trakt-export.ts    # The Trakt export: films, series and anime by IMDb id (pure)
│       ├── trakt-sync.ts      # What to send to Trakt per title, without sending anything twice (pure)
│       ├── trakt-pull.ts      # Getting the Trakt library onto the shelf: matching, merging, adding (pure)
│       ├── trakt-rating.ts    # Trakt's community rating for a card: parsing, ids, a day's cache (pure)
│       ├── trakt-recs.ts      # Trakt's related titles and personal recommendations (pure)
│       ├── reminders-settings.ts # Reminder on/off and "already announced" records
│       ├── tmdb.ts            # TMDB client, matching, season counts, air dates, retention
│       ├── tmdb-settings.ts   # TMDB token storage
│       ├── openlibrary.ts     # Open Library client, matching and subject cleaning
│       ├── book-info-settings.ts # Book info on/off
│       ├── messaging.ts       # sendToBackground with MV3 SW wake retry
│       ├── format.ts          # formatItemLine, formatItemsList, rating labels
│       ├── parser.ts          # Google knowledge panel parser (421 lines)
│       ├── book.ts            # Book author heuristics for Google panels
│       ├── book-jsonld.ts     # JSON-LD helpers for book metadata
│       ├── goodreads.ts       # Goodreads page parser
│       ├── book-filter.ts     # BookFilter page parser
│       ├── imdb.ts            # IMDb JSON-LD + DOM parser
│       ├── letterboxd.ts      # Letterboxd parser
│       ├── mal.ts             # MyAnimeList parser
│       ├── seriesgraph.ts     # Series Graph chart parser
│       ├── rottentomatoes.ts  # Rotten Tomatoes parser (JSON-LD + hero metadata)
│       ├── trakt.ts           # Trakt parser (client-rendered JSON-LD)
│       ├── media-jsonld.ts    # Shared JSON-LD helpers for Movie / TVSeries pages
│       ├── watch-sites.ts     # Watch sites: learn an address pattern from one example, build exact links
│       ├── items.ts           # Builders for tab, link and note items
│       ├── import.ts          # Backup JSON, Letterboxd and Goodreads CSV import
│       ├── settings-backup.ts # Settings that travel with a backup: collect, validate, describe (pure)

│       ├── list-import.ts    # Pasted lists of titles: parse the lines, plan what to add (pure)
│       ├── page-data.ts       # requestPageData: ask the content script, inject if missing
│       ├── year.ts            # normalizeYear helper
│       ├── keep-settings.ts   # Keep note config, routing, storage
│       ├── keep-sync.ts       # appendToKeepList, syncItemToKeep, testKeepAppend
│       ├── keep-append-page.ts # MAIN-world Keep DOM script (injected via scripting API)
│       └── keep-debugger.ts   # trustedInsertTextInKeep via Chrome debugger API
├── tests/
│   ├── fixtures/              # Optional saved HTML snapshots (gitignored)
│   ├── parser.test.mjs        # Google knowledge panel
│   ├── format.test.mjs
│   ├── year.test.mjs
│   ├── storage.test.mjs       # Dedupe keys, URL normalisation, restoring items
│   ├── user-data.test.mjs     # Status, tags, rating, progress and per-season rules
│   ├── fuzzy.test.mjs         # Duplicates and merging
│   ├── pick-filters.test.mjs  # Which items a type, length or genre filter keeps
│   ├── seasons.test.mjs       # Season-by-season progress helpers
│   ├── status-view.test.mjs   # Which items each status filter keeps, and the default view
│   ├── reminders.test.mjs     # Due dates, refresh rules, notification text
│   ├── coming-up.test.mjs     # Window, grouping and headings for the Coming up screen
│   ├── episode-ratings.test.mjs  # Bands, cleaning, grid layout and averages for the ratings grid
│   ├── background-ratings.test.mjs  # The episodeRatings action: session cache, errors, no token
│   ├── tmdb-search.test.mjs   # Result parsing, anime guess, franchise matching, on-shelf matching, when the search is offered
│   ├── trailer.test.mjs       # Which video becomes the trailer
│   ├── csv.test.mjs           # CSV writing and the formula guard
│   ├── letterboxd-export.test.mjs  # What goes in the Letterboxd files, and what is left out
│   ├── new-seasons.test.mjs   # Which finished series have an unwatched season, and how they are ordered
│   ├── trakt-auth.test.mjs    # PKCE values, sign-in answer checks, token parsing
│   ├── trakt-export.test.mjs  # What goes in the Trakt file, and what is left out
│   ├── trakt-sync.test.mjs    # What is sent per title, batching, request bodies, reading what Trakt has
│   ├── trakt-pull.test.mjs    # Matching Trakt titles, progress only forward, ratings kept, nothing sent back
│   ├── trakt-rating.test.mjs  # Trakt rating as a percentage, lookup ids, cache freshness
│   ├── trakt-recs.test.mjs    # Parsing Trakt's suggestion lists, limits, no repeats
│   ├── background-trakt.test.mjs    # Connect, send, retry and disconnect against a fake Trakt
│   ├── background-search.test.mjs   # The searchTmdb and addFromTmdb actions
│   ├── undo.test.mjs
│   ├── tmdb.test.mjs
│   ├── openlibrary.test.mjs
│   ├── background-*.test.mjs  # Service worker with a fake chrome: books, undo, seasons, reminders
│   ├── watch-sites.test.mjs   # Learning address patterns and building watch links
│   ├── keep-settings.test.mjs
│   ├── imdb.test.mjs
│   ├── seriesgraph.test.mjs
│   ├── rottentomatoes.test.mjs
│   ├── trakt.test.mjs
│   ├── settings-backup.test.mjs # Settings in backups: what is saved, what is checked on the way in

│   ├── list-import.test.mjs   # Pasted lists: line formats, headings, duplicates
│   └── import.test.mjs        # CSV parsing, Letterboxd / Goodreads / backup import
├── icons/
│   ├── icon.png               # Master icon (source for all sizes)
│   ├── icon16.png             # Generated by generate-icons.mjs
│   ├── icon32.png
│   ├── icon48.png
│   ├── icon128.png
│   └── anime_logo.png         # Displayed for anime-type items in the popup
├── scripts/
│   ├── build.mjs              # esbuild config: bundles 3 IIFE entry points to dist/
│   ├── build-test-parser.mjs  # Builds ESM bundles in dist-test/ for node:test
│   └── generate-icons.mjs     # Creates circular icon16/32/48/128.png via Python/Pillow
├── dist/                      # Built extension output (gitignored, loaded by Chrome)
├── dist-test/                 # Test bundles (gitignored)
├── manifest.json              # Chrome MV3 manifest
├── tsconfig.json              # TypeScript config (noEmit, strict, DOM.Iterable)
├── package.json
├── README.md
├── DEVELOPER.md               # This file
└── LICENSE
```

---

## Stack

| Layer | Technology |
|-------|-----------|
| Language | TypeScript 5, strict mode |
| Bundler | esbuild — three IIFE bundles (`content.js`, `background.js`, `popup.js`) |
| Test runner | Node.js built-in `node:test` + jsdom (no extra framework) |
| Extension API | Chrome Manifest V3 |
| Fonts | System font on macOS, bundled Geist elsewhere; icons from a bundled Material Symbols Rounded subset. Nothing loads from the network. |

---

## NPM scripts

| Command | What it does |
|---------|-------------|
| `npm run build` | Compiles TypeScript via esbuild into `dist/`, copies `popup.html`, joins `src/popup/styles/*.css` into `popup.css`, copies the fonts |
| `npm run watch` | Same as build but re-runs on every file save |
| `npm test` | Builds `dist-test/` bundles then runs all `tests/*.test.mjs` with `node --test` |
| `npx tsc --noEmit` | Type-check only, no output (useful in CI or before committing) |

---

## Generating icons

The extension uses four icon sizes (16, 32, 48, 128 px) and one special `anime_logo.png`. The sized icons are generated from a single master file using a Python script.

### When to regenerate

Regenerate any time `icons/icon.png` is replaced or modified.

### Steps

```bash
# Make sure Pillow is installed
pip install pillow

# Run the generator
node scripts/generate-icons.mjs
```

This overwrites `icons/icon16.png`, `icons/icon32.png`, `icons/icon48.png`, and `icons/icon128.png` with circular-cropped versions of `icon.png`.

### What the script does

1. Opens `icons/icon.png` using Pillow.
2. For each target size, resizes the image at 4x supersampling then downscales for smooth antialiasing.
3. Applies a circular mask so the icon has rounded transparent corners.
4. Saves the result as a compressed PNG.

The Python code is embedded directly inside `scripts/generate-icons.mjs` as a string and executed via `python -c`, so no separate `.py` file is needed.

### Troubleshooting

| Problem | Fix |
|---------|-----|
| `Missing icons/icon.png` | Add your master icon at `icons/icon.png` first |
| `python: command not found` | Try `python3 scripts/generate-icons.mjs` or add Python to your PATH |
| `ModuleNotFoundError: No module named 'PIL'` | Run `pip install pillow` |

---

## Running tests

Tests cover the pure logic (formatting, dedupe, Keep settings, import) and the parsers, using small inline HTML snippets loaded into jsdom. The Keep page automation (`keep-append-page.ts`, `keep-sync.ts`) is not covered and needs a manual check against a real Keep note.

```bash
npm test
```

This runs two steps internally:

1. `node scripts/build-test-parser.mjs` — builds ESM bundles for each shared parser into `dist-test/`.
2. `node --test tests/*.test.mjs` — runs all test files using Node's built-in test runner.

### Adding fixtures

Inline snippets are preferred. For checking a parser against a full real page, save it under `tests/fixtures/`, which is gitignored (kept local) to avoid storing third-party HTML in the repo. Tests that read fixtures should skip when the file is missing so `npm test` still passes on a fresh clone. To add a fixture:

1. Open the target page in Chrome.
2. Save the full HTML (`Ctrl+S` or `File > Save page as > Webpage, Complete`).
3. Place it at `tests/fixtures/sitename_title.html`.
4. Reference it in your test file using `fs.readFileSync`.

---

## Adding a new parser source

Follow these steps to add support for a new website.

### 1. Shared parser (`src/shared/mysource.ts`)

```typescript
import type { ParsedMedia } from "./types.js";

export function isMysourcePage(doc: Document = document): boolean {
  // return true if the current URL matches your source
}

export function parseMysourcePage(doc: Document): ParsedMedia | null {
  // extract and return metadata, or null if not found
}
```

### 2. Wire it into the content script (`src/content/main.ts`)

The content script parses the page only when the popup, toolbar badge, shortcut or context menu asks, so there is no per-site handler or observer to write. Add the site to the `Site` union, then:

```typescript
import { isMysourcePage, parseMysourcePage } from "../shared/mysource.js";

// In detectSite(), before the Google Search fallback:
if (isMysourcePage()) return "mysource";

// In parseSite():
case "mysource":
  return withSource(parseMysourcePage(document), document.title);
```

The second argument becomes `googleQuery` (falls back to the parsed title). `sourceUrl` defaults to the URL without its query string. The poster thumbnail comes from JSON-LD `image`, then `og:image`; add a case to `posterFor()` only if the site needs something different.

### 3. Manifest (`manifest.json`)

Add the host under both `host_permissions` and a new entry in `content_scripts`:

```json
"host_permissions": [
  "https://www.mysource.com/*"
],
"content_scripts": [
  {
    "matches": ["https://www.mysource.com/page/*"],
    "js": ["dist/content.js"],
    "run_at": "document_idle"
  }
]
```

### 4. Tests

Add `"mysource"` to the entry list in `scripts/build-test-parser.mjs`, then add `tests/mysource.test.mjs` following the pattern in `tests/imdb.test.mjs`.

---

## Releases and versioning

Releases are automatic. **You do not edit versions or push tags.** The full rules are in [AGENTS.md](AGENTS.md).

In short: merge to `main`, and GitHub Actions tests it, picks the next version, tags it and publishes the release with a ZIP.

| Put this in a commit message on `main` | Bump | Example |
|---|---|---|
| nothing | patch | `1.1.0` to `1.1.1` |
| `#minor` | minor | `1.1.0` to `1.2.0` |
| `#major` | major | `1.1.0` to `2.0.0` |

- **Patch:** bug fixes, parser fixes, CSS tweaks. **Minor:** new feature, parser or setting. **Major:** breaking change
  to the saved data format.
- Docs-only, tests-only and workflow-only changes do not release. Add `[skip ci]` to a commit message to skip a release.
- To choose the bump by hand, open **Actions, Release, Run workflow** and pick `patch`, `minor` or `major`.
- Preview the next version without changing anything: `node scripts/release-version.mjs`.

After a release you will see a `chore(release): vX.Y.Z [skip ci]` commit on `main`, a `vX.Y.Z` tag, and a release with
`KeepShelf-vX.Y.Z.zip` attached.

### Requirements for it to work

- `package-lock.json` must be committed (the workflow runs `npm ci`).
- GitHub Actions must be allowed to push to `main`. If `main` has branch protection, add a bypass for GitHub Actions.
- In the repo settings, Actions workflow permissions must allow read and write (the workflow also requests
  `contents: write` itself).

---

## How the release workflow works

`.github/workflows/release.yml` runs on every push to `main` (except the ignored paths above) and on the manual
"Run workflow" button. Only one run happens at a time.

```
push to main
    |
    v
GitHub Actions (ubuntu-latest)
    |
    +-- checkout (full history)          tags and commit messages are needed
    +-- already tagged?                  stop if HEAD already has a v* tag
    +-- npm ci                           install exact deps from package-lock.json
    +-- npx tsc --noEmit                 type-check
    +-- npm test                         run tests/*.test.mjs
    +-- scripts/release-version.mjs      next version = max(latest tag, files) + bump; writes the files
    +-- pip install pillow + generate    produce icon16/32/48/128.png
    +-- npm run build                    compile TypeScript into dist/
    +-- zip                              manifest.json + dist/ + icons/ + README + LICENSE
    +-- commit, tag, push (atomic)       "chore(release): vX.Y.Z [skip ci]" and the tag, to main
    +-- softprops/action-gh-release      create the release, attach the ZIP
```

Everything that can fail (install, type-check, tests, build, packaging) runs **before** anything is pushed, so a
failed run leaves no stray tag or version commit.

The version logic is in `scripts/lib/version.mjs` and is unit-tested in `tests/version.test.mjs`.

The ZIP contains everything Chrome needs to load the extension unpacked:

```
KeepShelf-vX.Y.Z.zip
├── manifest.json
├── dist/
│   ├── background.js
│   ├── content.js
│   ├── popup.js
│   ├── popup.html
│   ├── popup.css
│   └── fonts/
├── icons/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   ├── icon128.png
│   └── anime_logo.png
├── README.md
└── LICENSE
```

End users download this ZIP, extract it anywhere permanent, and load that folder via `chrome://extensions > Load unpacked`. No Node.js, Git, or terminal required on their side.

### The fallback workflow

`.github/workflows/release-manual-tag.yml` is the old process: it runs when someone pushes a `v*.*.*` tag by hand and
requires the tag to equal the version already in `manifest.json` and `package.json`. It exists only as an emergency
fallback if `release.yml` is broken. Do not use it otherwise, because mixing the two can create duplicate releases.

## Popup design and icons

The popup follows Apple's materials: plain grouped surfaces for content, frosted glass only for what floats over it
(the shelf header, tab bar, sheets, popovers and toasts). The palette is "Mono": black and white only, so the posters
bring the colour. The solid accent behind text uses `--tint-fill`; accent text and icons use `--tint`. Colours, radii and motion are tokens in
`src/popup/styles/00-tokens.css`; use them rather than new literal values.

Settings → Appearance picks Automatic, Light or Dark (`keepshelf.theme` in localStorage, included in backups). The
choice is set as `data-theme` on `<html>` by `dist/theme.js`, a tiny script loaded in `<head>` so there is no flash of
the wrong theme. The dark token values appear twice in `00-tokens.css` (system dark and forced dark); keep them in step.

The icon font contains only the icons listed in `src/popup/icon-names.txt`. To use a new icon:

1. Add its name (from [Material Symbols](https://fonts.google.com/icons)) to `icon-names.txt`.
2. Run `node scripts/fetch-icon-font.mjs` to download the new subset into `src/popup/fonts/`.
3. Commit both files. `tests/popup-icons.test.mjs` fails if the popup uses an icon that isn't in the list.

`tests/popup-dom-contract.test.mjs` checks that every id `popup.ts` looks up is in `popup.html`, so a markup change
can't blank the popup.
