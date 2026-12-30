# Changelog

Every Linen release, newest first. Each entry is the summary that goes into the release's notes on GitHub; the release workflow copies it from here (see `.github/workflows/release.yml`).

## v0.9.0 — 2026-12-29

Linen 0.9.0 adds visual copy confirmation across every reader copy button and promotes the `v0.9.0-rc` release verification and Homebrew updates to a stable release.

- **Visual copy confirmation:** Clicking **Copy** on the selection bar now closes the bar immediately and shows a brief **Copied** pill anchored where the button was. Clicking **Copy explanation** in Reading Lens, **Copy** in a footnote peek, or **Copy note** on a margin note card confirms the copy in place with a check mark and no horizontal layout shift across all five UI languages.
- **Verification and release readiness:** Includes the unattended EPUB corpus smoke runner (`scripts/corpus-smoke.sh`), the `v1.*` fail-closed Apple Developer ID release gate, and automatic Homebrew tap notification on stable releases.
- **Signing note:** This release is ad-hoc signed with Ed25519-signed updater archives (`v1.0.0` remains gated on Apple Developer ID signing and notarization). On first launch, allow Linen in **System Settings › Privacy & Security** or install with Homebrew `--no-quarantine`.

## v0.9.0-rc — 2026-12-29

Linen 0.9.0-rc is the pre-1.0 release candidate for external macOS reader trials. It includes every reader, library, backup, security, and Homebrew documentation update from `v0.8.0` and `v0.8.1`, plus the `v1.0.0` release verification gates.

- **Pre-release signing note:** This release candidate is ad-hoc signed with Ed25519-signed updater archives (`v1.0.0` remains gated on Apple Developer ID signing and notarization). On first launch, allow Linen in **System Settings › Privacy & Security** or install with Homebrew `--no-quarantine`.
- **Verification and release readiness:** Includes the unattended EPUB corpus smoke runner (`scripts/corpus-smoke.sh`, exercised across 47 real-world EPUBs), the `v1.*` fail-closed Developer ID release gate, and the `v1.0.0` acceptance checklist.

## v0.8.1 — 2026-12-28

Linen 0.8.1 is a security update. We recommend updating before opening books from unfamiliar sources.

- Updated `ammonia` to 4.2.7 to fix a gap in HTML sanitization.
- Updated `serde_json` to 1.0.157 to address three issues with malformed JSON.
- Updated `curve25519-dalek` to 5.1.0 in the test and development tools.

## v0.8.0 — 2026-12-27

Linen 0.8.0 hardens the reader and library, adds built-in SQLite backup and restore, makes edition replacement reversible, and gives you explicit control over automatic update checks.

- **Library backup and restore:** Open **Settings › Library** to save a consistent online SQLite backup (`linen-backup-*.db`) of your reading places, highlights, notes, and library metadata, or restore from a verified backup without touching files on disk by hand.
- **Reversible edition replacement:** When you import a newer edition of a book already in your library, Linen shows **Keep both** and **Undo** in the confirmation toast and keeps a snapshot of the previous edition for 14 days so you can also restore it from **Book info**.
- **Update checks and privacy disclosure:** **Settings › General** adds **Check for updates automatically** (which takes effect immediately without restarting) and **Check now**. **Settings › About** and the README now state the exact three cases where Linen connects to the network: automatic or manual update checks on GitHub Releases, the opt-in extension catalog on GitHub Pages, and hosts you explicitly allow for an extension.
- **Reader, search, and export hardening:** Stricter HTML, CSS, and SVG sanitization; improved fixed-layout fidelity and chapter-switching lifecycle; a regex search watchdog and mark cap so pathological patterns stay responsive; ruby-aware text selection and copy; CJK-aware library sorting; and unplaced highlights and notes preserved when exporting Markdown.
- **Extension catalog hardening:** Installing from **Settings › Extensions › Browse** now shows the permission consent sheet before downloading package bytes and enforces archive size limits.
- **Smaller library and binary:** Dormant sync tables and unused sync crates have been removed. On first launch, Linen saves an automatic pre-migration backup of your database before upgrading the schema (migrations v17 and v18).

**Translations:** unreviewed languages are now marked `(Beta)` in **Settings › General › Language**. Translators can export only the strings added or changed since `v0.3.0` with `node scripts/i18n/export.mjs --since v0.3.0`.

## v0.6.0 — 2026-11-24

Linen 0.6.0 adds an in-app extension catalog so you can browse and install extensions without downloading `.linenext` files by hand.

- **Extension catalog:** Open **Settings › Extensions** and switch to **Browse** to search, filter, download, and install extensions from Linen's signed static catalog (`https://quentinbest.github.io/Linen/catalog/v1/catalog.json`). Linen verifies the catalog signature and each package checksum before install, falls back to the saved catalog when you are offline, and shows the same permission consent sheet used for local `.linenext` installs.
- **Security updates:** Updated `cookie`, `url`, and `rustix` for known RustSec advisories.

**Translations:** the new Browse text in Spanish, Japanese, Simplified Chinese, and Traditional Chinese is a draft, still to be reviewed by native speakers.

## v0.5.3 — 2026-11-14

Linen 0.5.3 is a maintenance release. Nothing about reading changes. It is 0.5.2, which was not published, with one more security update.

- **Security updates.** The libraries Linen is built on are updated to versions with their known security problems fixed: the ones that make network connections (an extension's lookups, and Linen's own updates), clean dictionary entries, open EPUB files and keep the library's database.
- **The app icon** now sits on the macOS icon grid, so it is the same size as its neighbours in the Dock.
- **Extensions:** a host you allow an extension to reach counts at once, so the extension doesn't need to ask again or be restarted. Two lookups whose names differ only in capitals are told apart the same way in every system language.

**Your library is updated the first time 0.5.3 opens it.** Linen adds what it will need to sync between devices, which is not in this release: nothing is synced or sent anywhere, and your books, places, highlights and notes stay as they are. Linen 0.5.1 and earlier can't open the library afterwards, so copy the library folder first if you might go back.

No text changed, so the translations are the same as in 0.5.1.

## v0.5.2 — 2026-11-13

Not published. A security update for the library that cleans dictionary entries came out the day 0.5.2 was built, so 0.5.3 took its place with that update added. Everything 0.5.2 changed is in 0.5.3.

## v0.5.1 — 2026-10-13

Linen 0.5.1 fixes one thing in 0.5.0.

- **Highlights stay visible when you come back.** Going back to a highlight's page from the Notes tab after reading elsewhere, or turning pages into its chapter, could show the text with no highlight, underline or note dot. They now appear every time, in Pages and in Scroll.

No text changed, so the translations are the same as in 0.5.0.

## v0.5.0 — 2026-10-13

Linen 0.5.0 makes the selection bar shorter and quieter.

**Selection bar**

- **Icons:** Note, Copy, Search (Delete on a highlight) and Look Up now show their icons only. Each has a tooltip with its shortcut, when you rest the pointer on it or reach it with F6 and the arrow keys. VoiceOver still reads each action's name. The bar is about a third shorter.
- **Explain in context:** an extension's lookup can have its own button after Look Up, such as Explain's lightbulb. Selecting text still sends nothing until you choose it.
- **Clearer names:** two lookups with the same name now show which extension each comes from, for example “Explain (Test Lookup)”.

**Extensions** (Host API 1.2, experimental)

- **A lookup's icon:** a lookup can ask for an icon that Linen draws (for now, a lightbulb), and it gets its own button on the selection bar. Earlier versions of Linen refuse an extension that asks for one.

**Translations:** the new text in Simplified Chinese, Traditional Chinese, Japanese and Spanish is a draft, still to be reviewed by native speakers.

## v0.4.2 — 2026-10-12

- One click in the book text closes every panel, including Contents, Notes and Search docked beside the text on wide windows.

## v0.4.1 — 2026-10-12

- Explain answers again. Before, every lookup hung for 10 seconds and failed, whatever the provider.
- Scrolling over a panel (Aa, the selection bar, a note, a peek) scrolls the panel instead of turning the page and closing it.
- Scrolling in the Settings window no longer turns pages in the book.
- Panels close when you click outside them.
- Right-clicking a selection offers everything in the selection bar, including Look Up with Explain.
- A slow AI provider no longer counts toward an extension being suspended.

## v0.4.0 — 2026-10-11

Linen 0.4.0 looks words up in place, in your own dictionaries as well as your Mac's, and lets extensions answer there too.

**Look Up**

- **A new peek:** Look Up opens under the selection, never over the line you're reading. It closes when you turn the page, scroll, resize or press Esc, and you never lose your place.
- **Your own dictionaries:** add MDX dictionaries (with their MDD files) in Settings › Dictionaries, and put them in the order you want. Look Up opens on the first one with an entry; this Mac's dictionaries stay in the list. Entries are shown as their authors made them, on a light card in every theme. They can't run scripts or reach the internet.
- **Choose where to look:** the name above the answer is a menu: your dictionaries, this Mac's, and lookups from extensions you've installed, in each language you use (Linen's language, your Mac's preferred languages, and English).
- **Highlights too:** click a highlight, and its bar offers Look Up and your extensions' lookups.

**Extensions** (Host API 1.1, experimental)

- **Lookups:** an extension can answer in the peek with plain text that Linen lays out and labels. Nothing is sent until you choose it; the first time it sends text to a site, it says what and where, and waits for Continue. **What was sent** shows the exact request.
- **Sites on request:** an extension can ask for a site when it needs one, in a sheet from Linen. Allowed sites are listed in Settings › Extensions under “Sends to”, with Remove.
- **Keys stay with Linen:** an extension can ask you for an API key. You type it into a Mac dialog, it goes into your Mac's Keychain, and Linen adds it only to requests to that one site. The extension never sees it. Removing the extension removes its keys.
- **Options pages:** an extension can have its own Options…, in Settings › Extensions and in the peek's menu.

**Also**

- The selection bar's focus ring is easier to see in every theme.
- Linen is now MIT-licensed.

**Translations:** the new text in Simplified Chinese, Traditional Chinese, Japanese and Spanish is a draft, still to be reviewed by native speakers. Everything that was in 0.3.0 is unchanged.

## v0.3.0 — 2026-10-08

Linen 0.3.0 speaks Simplified Chinese, Traditional Chinese, Japanese and Spanish.

**Languages**

- **Four new languages:** menus, settings, messages and screen-reader text in Simplified Chinese, Traditional Chinese (Taiwan usage), Japanese and Spanish.
- **Follows your Mac:** Linen uses the first of your Mac's preferred languages that it has, or the language you choose for Linen in System Settings › General › Language & Region › Applications. If your Mac's language isn't one of these, Linen stays in English.
- **Or choose in Linen:** Settings › General › Language. The new language applies after Linen restarts.
- **Books keep their own language:** titles, contents, quotes and footnotes are marked with the book's language, so Chinese and Japanese characters take the book's forms and VoiceOver reads them in the right voice.

**Also**

- **Dates, times, percentages and sorting** follow the chosen language. English looks as before.
- **In Chinese and Japanese,** lines break between phrases rather than in the middle of a word, and headings use the system font.

## v0.2.1 — 2026-10-06

Linen 0.2.1 fixes navigation and scrolling problems found in everyday reading.

**Fixes**

- **Contents and search in Scroll mode:** choosing a chapter or a search result now goes straight there. Before, the page could stutter, show the chapter in the wrong place first, or not move at all.
- **Scrolling Contents:** the wheel and trackpad scroll only Contents, also at its top and bottom; the book stays where it is.
- **Toolbars in Scroll mode:** moving the pointer to the top or bottom edge brings up both bars, as it does when turning pages.

**Also**

- **A minimum window size of 760 × 480,** so the reader and its controls always fit.
- **Long titles** in the top bar end in “…” instead of running over the buttons.
- **Messages** such as “Back to page …” sit above the bottom bar while it shows, so they no longer cover the progress bar.

## v0.2.0 — 2026-10-02

Linen 0.2.0 brings the first set of comfort features after the first release.

**Reading**

- **Font and page width** in the Aa popover, for all books: the book's own fonts, Literata, the system sans, or OpenDyslexic; narrow, normal or wide pages.
- **Publisher styles** (Settings › Reading): Full, Balanced or Off. One badly styled book can be simplified on its own with _Simplify Styles for This Book_, with Undo.
- **Look Up**: select a word and choose Look Up (or press ⌃⌘D) to see its definition from the dictionaries on your Mac. Nothing leaves your Mac.
- **Search options**: whole words, and regular expressions.

**Library and shortcuts**

- **List view**: show All books as covers or as a list.
- **Your own shortcuts** (Settings › Shortcuts): change or remove any command's shortcut, including commands from extensions.

**Extensions**

- A new `reading.sessions` permission lets an extension hear when, and how long, you read, for example to keep reading statistics. Linen keeps none itself.

**Also**

- A new app icon.
- If this copy of Linen can't update itself (a standard account, or an app an administrator installed), it now says when a new version is available, with a link to download it.

## v0.1.2 — 2026-10-01

Linen 0.1.2 fixes the edges in immersive mode.

- Moving the pointer to an edge brings the progress bar back, and the bottom edge works again.

## v0.1.1 — 2026-09-30

Linen 0.1.1 makes immersive mode quieter and fixes what a code review found.

- **Immersive mode:** no location line, and the top edge brings back the top bar alone, with the title only.
- **Fixes:** Linen saves your place before it quits, importing a book again is safe, a book's XML is checked more strictly, and the updater is more robust.

## v0.1.0 — 2026-09-26

The first release of Linen, a quiet EPUB reader for macOS.

**Requirements:** macOS 13 or later with Safari 16.4 or later.

**Download:** `Linen_0.1.0_aarch64.dmg` for Apple silicon, `Linen_0.1.0_x64.dmg` for Intel Macs.

**First open:** this build is not yet signed with an Apple Developer ID, so macOS asks before opening it. After dragging Linen to Applications:

- Control-click Linen and choose **Open**, then **Open** again; or
- open it once, then go to System Settings › Privacy & Security and choose **Open Anyway**.

**What's in it:**

- Pages and Scroll reading, including right-to-left and vertical writing.
- Contents, Go to, search, and highlights and notes with Markdown and W3C export.
- Themes (Paper, Sepia, Night), a library, and extensions.
- VoiceOver support.

Linen sends nothing anywhere; your library stays in one folder on your Mac (see the README for backup and restore).

**Updates:** Linen checks once a day and installs signed updates in the background.
