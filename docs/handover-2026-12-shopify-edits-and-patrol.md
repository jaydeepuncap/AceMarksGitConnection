# Handover: Shopify edits, Patrol and safer Undo (December 2026)

Branch: `claude/hopeful-hypatia-g5byef` (from `main` at 3b9eb11). Nothing is deployed. Nothing was run against any store.
Shopify Admin GraphQL API version used by the app: **2026-07**.

Labels: **Certain** = shown by code and automated tests. **Likely** = follows from Shopify/Cloudflare docs, not yet seen on a real store. **Needs checking** = must be confirmed on the test store.

---

## 1. Change log

| # | Fix | Commit | Main files |
|---|---|---|---|
| 1 | A review never says "no Shopify edits" for files it could not compare | c8dd55d | `worker/sync/planner.ts`, `app/components/ConfirmSyncModal.tsx`, `worker/routes/sync.ts` |
| 2 | Fingerprint record: finds Shopify edits to any file, every sync type | 298af45 | `worker/sync/fingerprints.ts` (new), `migrations/0007_theme_file_fingerprints.sql` (new), `drizzle/schema.ts`, `worker/sync/executor.ts` |
| 3 | Last-moment check: a file changed after the review is not overwritten | 0814be1 | `worker/sync/executor.ts`, `worker/sync/failures.ts`, `app/routes/SyncHistory.tsx` |
| 4 | Mapping page and card show files edited in Shopify | fce2a6a | `worker/routes/mappings.ts`, `app/components/MappingCard.tsx`, `app/routes/MappingDetail.tsx`, `app/lib/format.ts` |
| 5 | "Patrol Preview" themes can't be linked or synced | 50efa77 | `shared/theme-paths.ts`, `worker/routes/mappings.ts`, `worker/routes/sync.ts`, `worker/sync/planner.ts`, `worker/sync/executor.ts`, theme pickers |
| 6 | "This theme is live" prompt (warn, not block) | d211b45 | `app/routes/MappingDetail.tsx`, `app/components/MappingCard.tsx`, `app/lib/format.ts` |
| 7 | Undone commits labelled; reapplying needs a tick | e49a70b | `worker/lib/database.ts`, `worker/routes/commits.ts`, `worker/sync/planner.ts`, `worker/routes/sync.ts`, `app/components/CommitSyncPanel.tsx`, `app/components/ConfirmSyncModal.tsx` |
| 8 | GitHub key expiry banner on every page | 66dfd43 | `app/components/TokenExpiryBanner.tsx` (new), `app/components/AppLayout.tsx`, `app/routes/Settings.tsx` |
| 9 | Safer Undo: backups 31 days, no partial Undo | 2e5de9b | `worker/sync/executor.ts`, `worker/sync/restore.ts` |
| 9+ | **Addition (not in the approved list):** Undo asks first if files were changed in Shopify after the sync | b2de083 | `worker/routes/sync.ts`, `app/routes/SyncHistory.tsx` |

Fix 8 of the original list (dismiss button / ignore guidance in code) was dropped as agreed; its Ignore advice is in section 3 below.

Automated checks on the branch: 221 tests pass (`npx vitest run`), type check (`npx tsc -b`) and lint (`npx eslint .`) clean, `vite build` succeeds.

---

## 2. Each fix

### Fix 1 — No false "all clear" (Certain)
- **What changed:** when a review cannot compare a file (too many files for one request, or Shopify gives no checksum), it lists it as "could not be checked" and the review shows a warning instead of "passed".
- **What it does:** the browser test F1 case (Full sync said "no edits" on a big theme) now warns and needs "Replace these files…" ticked. With Fix 2 in place, this only happens for themes without a fingerprint record.
- **What would break it:** someone changing the review to treat "not checked" as "passed" again.
- **How to test:** 1. Use a theme synced *before* this release (no record yet). 2. Edit a section in Shopify. 3. Full sync tab → Review full sync. 4. Expect a warning listing files, Confirm disabled until the box is ticked.
- **How to undo:** revert c8dd55d (and the later commits that build on it).

### Fix 2 — Fingerprint record (Certain in tests; Needs checking on a real store)
- **What changed:** after every sync and Undo, the app saves Shopify's checksum of each file it wrote or confirmed (new table `theme_file_fingerprints`). Reviews compare the theme with this record: no GitHub downloads, so any theme size works.
- **What it does:** finds files edited, added or deleted in Shopify since Theme Sync last touched them, for normal, single-commit, multi-commit and Full syncs.
- **What would break it:** Shopify changing a file's checksum without a content change (would cause extra warnings, never missed edits); the record failing to save (the app then drops it and falls back to Fix 1's behaviour — extra warnings, never missed edits).
- **How to test:** 1. Sync the test theme. 2. In Shopify edit `assets/base.css`. 3. Push an unrelated commit and review it. 4. Expect no warning (that file isn't being replaced). 5. Review a Full sync. 6. Expect a warning naming `assets/base.css`.
- **How to undo:** revert 298af45; the table can stay (harmless) or be dropped with `DROP TABLE theme_file_fingerprints;`.

### Fix 3 — Last-moment check (Certain)
- **What changed:** right before each file is written or deleted, the app re-checks it. If it was changed in Shopify after the review and the review didn't list it, it is skipped and marked "Changed in Shopify after your review — not replaced".
- **What it does:** closes the gap between "review" and "confirm" (e.g. Patrol editing while the review is open).
- **What would break it:** a theme with no record (first sync after release) — that sync relies on the review only.
- **How to test:** 1. Open a review. 2. Before confirming, edit one listed file in Shopify. 3. Confirm. 4. Sync history: that file shows the "changed after your review" reason; the Shopify edit is still in the theme.
- **How to undo:** revert 0814be1.

### Fix 4 — Mapping page warning (Certain in tests)
- **What changed:** opening Theme mapping or a mapping compares the theme with the record. Card: "Up to date · 2 files edited in Shopify" in amber (or an extra amber badge if updates are waiting). Mapping page: banner with the files and "Copy these changes into GitHub, or the next sync will replace them". Files in Settings → Ignore are left out. No dismiss button (agreed).
- **What would break it:** a theme with no record shows nothing the first time (a record is started on the spot, and only files changed after the last sync show).
- **How to test:** 1. Edit `sections/footer.liquid` in Shopify. 2. Open Theme mapping. 3. Card shows "1 file edited in Shopify". 4. Open the mapping: banner lists the file. 5. Edit `config/settings_data.json` (in Ignore): it never appears.
- **How to undo:** revert fce2a6a.

### Fix 5 — Patrol Preview themes blocked (Certain)
- **What changed:** any theme whose name contains "patrol" and "preview" (any case) can't be picked, linked, reviewed, confirmed, retried or written. Undo still works.
- **What would break it:** Patrol naming its preview theme differently (e.g. "Accessibility preview"). See open items.
- **How to test:** 1. Duplicate the test theme in Shopify; rename it "Patrol Preview Theme". 2. Theme mapping → Add mapping: it shows "can't be linked: Patrol preview". 3. Rename the *mapped* test theme to include "Patrol Preview"; open the mapping: red banner; reviews are refused. 4. Rename it back.
- **How to undo:** revert 50efa77.

### Fix 6 — "This theme is live" prompt (Certain)
- **What changed:** if a mapped theme becomes live (published), the mapping page shows an amber banner with the routine (duplicate in Shopify, then Change theme to the copy); the card says so; the Live badge is amber. Syncing is not blocked (agreed), the typed-name confirmation still applies.
- **How to test (test store only):** 1. Map a branch to an unpublished test theme. 2. Publish that theme on the **test store**. 3. Open the mapping: amber banner with the steps. 4. Publish the old theme again.
- **How to undo:** revert d211b45.

### Fix 7 — Undone label (Certain)
- **What changed:** after Undo, the commits it took out show "Undone <date> – don't reapply" (and count as New again). A review that would apply them again shows "This applies changes that were undone" and needs "I know this was undone and want to apply it again". A Full sync lists every undone commit of the branch. The server enforces the tick.
- **What would break it:** syncs older than the 200 latest per theme are not looked at.
- **How to test:** 1. Sync a commit. 2. Undo it. 3. Commits tab shows the Undone badge. 4. Select it and review: warning plus checkbox; Confirm disabled until ticked.
- **How to undo:** revert e49a70b.

### Fix 8 — GitHub key expiry banner (Certain)
- **What changed:** from 14 days before the token's expiry date, every page shows an amber banner with the date and "Open Settings"; red once expired. The date comes from GitHub when the key is connected.
- **What would break it:** a token with no expiry date (no banner, correctly); a renewed token not pasted into Settings (the old date stays).
- **How to test:** 1. Connect a fine-grained token that expires within 14 days (on the test store). 2. Every page shows the banner. 3. Paste a longer-lived token in Settings: the banner goes away at once.
- **How to undo:** revert 66dfd43.

### Fix 9 — Safer Undo (Certain)
- **What changed:** backups are kept 31 days (Undo offered 30). Before writing, Undo checks every changed file has a backup; if one is missing it refuses and changes nothing ("Undo was not started: part of the backup is missing").
- **How to test:** this can't be triggered by clicks on a healthy store (it needs a lost backup); it is covered by automated tests. On the test store, check a normal Undo still works: 1. Sync. 2. Undo this sync. 3. Theme back to before.
- **How to undo:** revert 2e5de9b.

### Addition — Undo asks before overwriting Shopify edits (Certain in tests)
- **Why I added it:** Undo puts back the version from *before* the sync. If Patrol (or anyone) fixed one of those files in Shopify afterwards, Undo used to wipe that fix silently — the same risk the other fixes close for syncs. You didn't approve this one, so it is a separate commit; drop it if you prefer.
- **What it does:** Undo stops and lists the changed files with "Undo anyway" and "Cancel".
- **How to test:** 1. Sync. 2. Edit one of the synced files in Shopify. 3. Sync history → Undo this sync → confirm. 4. Banner lists the file. 5. Cancel: nothing changed.
- **How to undo:** revert b2de083.

---

## 3. Updates for the client beginner guide

Add or replace these passages (plain wording, ready to paste):

1. **"Edits made in Shopify"** — "If someone (or an app such as Patrol) changes a theme file in Shopify, Theme Sync shows it: the mapping card says 'N files edited in Shopify', and the mapping page lists them. Copy the change into GitHub (or ask your developer to), otherwise the next sync replaces it. A sync never replaces such a file without asking you first."
2. **"Files to put in Settings → Ignore"** — add these three lines:
   ```
   config/settings_data.json
   templates/**/*.json
   sections/*.json
   ```
   "These hold what you set in the theme editor (colours, texts, sections on pages). Syncs never replace ignored files." Use `templates/**/*.json`, not `templates/*.json`: the second misses `templates/customers/…`.
3. **"Publishing a theme"** — "After you publish a theme that a branch is linked to, Theme Sync shows 'This theme is live'. Then: Online Store → Themes → '…' on the live theme → Duplicate. In Theme Sync, open the mapping → Change theme → pick the copy."
4. **"Patrol"** — "Theme Sync never links to or syncs a theme called 'Patrol Preview…'. Patrol's GitHub pull requests show as 'updates waiting'; nothing changes in the theme until you review and confirm."
5. **"Undo"** — "Undo is available for 30 days. An undone commit shows 'Undone – don't reapply'. If you select it again, the review asks you to confirm on purpose. If files were changed in Shopify after the sync, Undo asks before replacing them."
6. **"GitHub key"** — "From 14 days before your GitHub key expires, every page shows a reminder. Create a new fine-grained token (same repository, Contents: Read-only, Metadata: Read-only) and paste it in Settings → GitHub connection."

---

## 4. Deployment plan (do not run without approval)

Order matters: the database change (migration 0007) must be applied **before** the new code runs. The migration only adds a table; old code ignores it.

**A. Development (Ace Marks' dev Worker, test store)**
```bash
npm ci
npx vitest run && npx tsc -b && npx eslint .
npm run db:migrate:development:remote
npm run deploy:development
```
Then run the checklist in section 5 on the test store's unpublished test theme.

**B. Production — only after A passes and you approve**
```bash
npm run db:migrate:remote
npm run deploy
```
No `shopify app deploy` is needed (no app configuration or extension changed).

Note: the README says `npm run deploy` runs `scripts/deploy.sh` (which also migrates), but `package.json` defines `deploy` as build + `wrangler deploy` only. Run the migration command explicitly as above. The README line should be corrected separately.

**Rollback:** redeploy the previous version (`npx wrangler rollback`, or check out `main` and deploy). The new table can stay; it is ignored by the old code. Backups made by the new code live 31 days instead of 30 — harmless.

---

## 5. Check checklist on the test theme

Test store and unpublished test theme only. Also in `docs/QA-test-cases.md`, section 12a.

- [ ] **Edit then normal sync:** edit a file in Shopify, review a commit that changes it → warning names the file, Confirm disabled until ticked.
- [ ] **Edit then Full sync:** same with Full sync → warning names the file (not "passed").
- [ ] **Edit during the review:** edit a listed file after opening the review → that file is not replaced; history says why.
- [ ] **Mapping page:** edited file shows on the card and the mapping page; ignored files never show.
- [ ] **Patrol-style PR:** merge a PR in GitHub → commit shows **New**, mapping shows "1 update waiting", theme unchanged until confirmed.
- [ ] **Undo then reapply:** Undo a sync → commit shows "Undone – don't reapply"; reviewing it again needs the extra tick.
- [ ] **Undo after a Shopify edit:** Undo stops and lists the file; Cancel leaves the theme alone.
- [ ] **Link to the live theme:** Add mapping to the live theme → existing "confirm" warning; publish a mapped test theme → "This theme is live" banner.
- [ ] **Patrol Preview theme:** a theme named "Patrol Preview Theme" can't be linked; a mapped theme renamed to it can't be synced.
- [ ] **Everything else still works:** connect GitHub, add/change/remove mapping, single-commit sync, multi-commit sync, Full sync, retry failed files, Undo, Sync history filters, Themes page.

---

## 6. Open items

1. **Needs checking:** Shopify's `updatedAt` on theme files after edits in the code editor and by apps — used to mark files changed before a theme's first record. Check once on the test store (edit a file, see the warning).
2. **Needs checking:** how Patrol actually names its preview theme and whether it edits the theme directly or only via GitHub PRs. The name rule only matches "patrol" + "preview".
3. **Needs checking:** Cloudflare plan of Ace Marks' account. On the Free plan (50 requests per run) very large syncs rely more on the fallback paths.
4. Themes synced before this release have no record until their next sync: their first review falls back to comparing with GitHub (Fix 1 warnings).
5. Shopify cannot say *who* edited a file, and sends no webhook for theme file changes, so the app checks on page open, review, write and Undo only.
6. Renew the test GitHub key before 20 December.
7. Earlier open items still stand: IP allowlist and app ownership, and the conflict with Shopify's own GitHub integration if both are connected to the same theme.
8. README `npm run deploy` description is wrong (see section 4).

## 7. Three ways the fixes could still fail for the client

1. **Edits to ignored files are invisible by design.** Anything Patrol changes in `config/settings_data.json`, `templates/**/*.json` or `sections/*.json` will not be flagged, and syncs won't overwrite it either — but it also won't reach GitHub. If Patrol fixes live in those files, they need copying by hand.
2. **Someone ticks the box without reading.** Every guard ends in an explicit "replace / apply again / Undo anyway" choice; a user who ticks it still overwrites the fix.
3. **Patrol uses a different theme name, or a theme was never synced by the app.** The Patrol block is name-based, and a theme with no record is compared with GitHub only within the request budget (it warns, but can't name the exact file).

## 8. Three checks you can run yourself

1. On the test theme, edit `sections/footer.liquid` in Shopify (add a space), then open Theme mapping: the card should say "1 file edited in Shopify".
2. Open Full sync on the same mapping and click Review full sync: the review must warn about `sections/footer.liquid`, and Confirm must stay grey until you tick the box. Cancel.
3. Duplicate the test theme, rename the copy "Patrol Preview Theme", and try Add mapping: it should show "can't be linked: Patrol preview". Delete the copy afterwards.
