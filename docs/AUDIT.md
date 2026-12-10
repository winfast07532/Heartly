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
