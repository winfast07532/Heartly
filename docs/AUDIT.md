# Heartly code audit (December 2026)

How this was done: reading the sync/state/merge/media/push/backup/letters code line by line, live database and log
inspection, static analysis (ESLint undefined-variable pass, duplicate-code scan, dead-code scan), a security review of
every table policy and edge function, and 14 browser tests that drive the real app against a stubbed Supabase.
Not read line by line: themes.js, achievements.js, surprises.js, utils.js, the games (clicker, loveblast, pixelart) and
pet/ (310 KB of it is one content data file). Those were covered by static analysis and the existing tests only.

## What the code looks like (measured)
| | |
|---|---|
| App code | ~500 KB JS in 30 files + 125 KB `index.html` with 195 inline `onclick=` handlers + 217 KB CSS |
| Structure | no modules, no build: 35 blocking `<script>` tags sharing one global namespace (625 top-level names) |
| Undefined variables | none (24 lint hits, all false positives from `window.X = …`) |
| Dead functions | 3 of 425 |
| Copy-pasted code | 1.2% (10 clones) — duplication is **not** the problem |
| Swallowed errors | 28 empty `catch` blocks; 54 console calls; nothing recorded where you can read it |
| Tests | 14 scripts, previously never run automatically |
| Secrets in repo/history | none found |

The honest summary: the app is not rotten, but it has no seams. Everything shares globals and load order, so a change in
one file can silently break another, and the dangerous part is the shared-state sync, where one bug can delete data.

## Fixed (branch `claude/sync-hardening`, all with tests)
- Backups list timing out (25 MB per call) — fixed and deployed (`backup-state` v5).
- Sent letters/notes vanishing: overlapping pull/save race, failed saves swallowed, unsynced edits overwritten on reload.
- Pictures (97% of the 850 KB row) moved to Storage; saves ~1.7 MB → a few KB; idle polls fetch only a timestamp.
- Points/shop/pet corruption risk from a startup "merge unsynced edits" I introduced: replaced by an additive-only recovery.
- Phone storage filling up ("quota exceeded"), shown as a fake cloud failure: safe cache writes, slim archives, old-copy cleanup.
- Failed-save messages now state the real cause; Dev → Tools → Diagnostics keeps the last 40 errors and toasts.

## Open, by priority
1. **Anyone can send push notifications to your phones** (`send-push` has no auth; `evening-check` is public).
   Fix is written, tested only by review, NOT deployed. Order: merge → deploy client → deploy both functions → apply
   `migrations/005` (moves the evening-check cron job onto the Vault secret). Until 005 runs, deploying the new
   `evening-check` would stop evening notifications, so do the function and the migration together.
2. **`push_subscriptions` is publicly readable/writable.** Migration `003` — apply after the client is live.
3. **Local cache holds ~1 MB of inline pictures** in `localStorage` (phones allow ~5 MB). Safe now, but the real fix is
   to keep the cache in IndexedDB.
4. **`supabase-js@2` is loaded from a CDN unpinned** — a new release can change behaviour overnight. Pin it.
5. No error visibility before this audit. Diagnostics card added; consider forwarding errors to a table.
6. Sent-letter read receipts match by title (33 distinct titles of 34), so a duplicate title can mark the wrong letter.
7. `couple_state` etc. had full `anon` table grants (RLS blocks them, but remove): in `005`.
8. 2,100 cron database calls per 6 h from the pet alert job even when nothing is due.

## Suggested cleanup plan (each phase ships on its own, tests stay green)
- **Phase 1 (days):** CI on every push (workflow saved as `docs/ci-tests.yml`; copy it to `.github/workflows/tests.yml` — the access token I used is not allowed to create workflow files), pin the CDN script, apply the pending migrations, add a home/shop and a
  letters smoke test. Everything else depends on this safety net.
- **Phase 2 (about a week):** isolate the sync/state layer behind one small API so the rest of the app never touches
  `ptsVal`, `sentLetters`… directly; move the local cache to IndexedDB.
- **Phase 3 (weeks, optional):** split `index.html`'s inline handlers and the 625 globals into modules one screen at a
  time. Only worth doing screen by screen, and only with the Phase 1 tests protecting each step.

Deploy-order notes for everything pending are in `supabase/migrations/003…005` and `docs/OPERATIONS.md`.

## UI checkup (December 2026)
Method: every screen and overlay of Ana's side and Robert's Studio driven in a real browser at 360, 390, 430 and 768 px
wide; automated checks for sideways scrolling, clipped text, off-screen elements, undersized tap targets, "undefined/NaN/
[object Object]" text and console errors; the screenshots were then looked at by eye; a spell-check of all UI strings and
comments; a duplicate scan of every data list (achievements, shop, themes, surprises, ...).

Clean: no sideways scrolling or clipped text at any size, no console errors, no broken requests, no duplicate element ids,
no duplicate entries in any data list (ACH_DATA 51, SHOP_ITEMS 19, SURPRISE_DEFS 15, THEMES 10).

Fixed: the "<theme> applied!" toast fired on every launch and on every incoming sync (and covered the header); the Logs
"Relationship Timeline" header wrapped mid-label; undersized tap targets (Clear all, Show all, Unlock, Enable, calendar
arrows, delete icons); Dev shop rows had no inner padding; Dev tabs kept the old scroll position and hid the new heading;
user-typed text was inserted as raw HTML (a wish like `<b>x</b>` was interpreted, `love<you` lost its words) at 14 places.

Open (decisions or larger changes, not fixed):
- "Points Earned" on Logs, the profile and Robert's overview shows the current balance, not the lifetime total
  (`totalPtsEarned`), so it goes down when points are spent. Rename it or switch the number — your call.
- Theme picking exists twice (Settings > Appearance and Shop > Themes).
- 277 of 653 cat-shop items have auto-generated names ("Climbing tower 74", "Flowerfood 01").
- Romanian surprise messages have no diacritics and one typo ("scrio" for "scrie-o"): `js/surprises.js`.
- Two bottom-nav icons in Robert's Studio are the same gear (Studio and Settings); "Happy" and "Loved" moods share a heart.
- Explore's sort chips are cut off at the right edge with no scroll hint.
- "Push notifications off - tap to enable alerts on your iPhone" assumes an iPhone.

## Follow-up (love languages, flicker)
- **Love languages were duplicated in the cloud: 60 entries, 12 copies of the same 5**, growing by 5 at a time (50 → 55 →
  60 across recent backups). Cause: opening the profile before the cloud state had loaded found an empty list, created the
  5 defaults and saved them, and the sync merge appended them to the real list (items had no id, so identical items were
  counted, not merged). Fixed: ids on the items, defaults are only saved once the cloud state is confirmed, and every
  incoming state is de-duplicated (keeping a value you edited). The first save after the update replaces the bloated list;
  checked against the real merge function with the live data (60 → 5). No other list in the cloud has duplicates.
- **Recent-transactions flicker:** the list was rebuilt (replaying its entry animation) after every save, and saves arrive
  about once a second while a Color-by-Number game is being played (the game saves on each commit; one iPhone sent 214
  saves in 3.4 minutes). It now rebuilds only when its contents change.
- Not changed: how often the game saves. Batching those saves would cut server calls but widens the window where a closed
  app loses colouring progress, so it is a separate decision.
