# CMA + FQE Chess Player Lookup

A Chrome extension (side panel) for looking up Québec scholastic chess players across the two rating systems used in Québec: **Chess'n Math Association (CMA)** and **Fédération québécoise des échecs (FQE)**.

Enter a player's **name**, **CMA ID**, or **FQE matricule** and get both systems' records merged into a single view — no need to search two websites and piece the results together yourself.

> **Unofficial tool.** Not affiliated with the Chess'n Math Association or the FQE. All data comes from their public websites and belongs to them.

## Features

- **One search box for everything** — a name, a 7-digit CMA ID, or a 5–6 digit FQE matricule. Name search covers both systems; if several players share a name, a picker shows rating / school (CMA) or region / membership expiry (FQE) so you can choose the right person.
- **Player card** — current CMA rating, FQE rapid and classical ratings, and a combined win–draw–loss record with win rate across both systems.
- **Merged tournament history** — CMA and FQE events in one chronological list, with per-round results on click, plus a year filter.
- **Head-to-head** — type an opponent's name or ID, or click any row in the opponents table, to see every past meeting across both systems.
- **Opponents table** — every opponent faced, sorted by number of games played.
- Long lists are paginated ("show more"), and results load progressively as data arrives.

## How it works

The two systems share no common ID, so the extension bridges them **by player name**: a CMA player's name is matched against the FQE membership directory, and once confirmed, the pairing is remembered locally so later lookups merge automatically. If several FQE members share the name, you pick the right one once.

The extension runs entirely in your browser. Queries go directly to the two public sites (`chess-math.org` and `fqechecs.qc.ca`); there is no server, no account, and no analytics. The only thing stored locally (via `chrome.storage.local`) is the CMA ↔ FQE pairing map you confirm.

## Install

**From the Chrome Web Store:** *(listing in preparation)*

**Load unpacked (developer mode):**

1. Download or clone this repository and unzip if needed.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.
4. Click the extension's toolbar icon — the lookup opens in the side panel.

## Usage notes

- Player names are registered in French spelling on both sites; if a name search finds nobody, try swapping first/last name order.
- CMA IDs are 7 digits; FQE matricules are 5–6 digits. The extension tries the likely system first based on length, then falls back to the other.
- The year filter accepts a 4-digit year (e.g. `2026`); leave it blank for all years.

## Tech

Manifest V3, plain JavaScript — no build step, no dependencies. Permissions: `sidePanel`, `storage`, and host access to the two data sites only.

## Privacy

See `privacy.html` in this repository for the full privacy policy: the extension collects no personal data and transmits nothing anywhere except the two public chess sites it queries on your behalf.
