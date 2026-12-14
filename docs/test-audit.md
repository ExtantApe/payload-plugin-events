# Test audit

Newest first.

## 2026-12-13: appearances.startTicked (K1295)

- **Covered, added** (`test/start-ticked.test.ts`): new events start with the box unticked and their dates follow; one event can switch it on; an event with no saved choice (cleared in its version row too, since the date hook reads the latest version) follows the option; a one-time event's date stays unticked; a non-boolean option stops start-up.
- **Checked by hand in review, not kept as tests:** with the option unset, behavior matches the old code for true, false, null and missing; no access, scope, draft or drop-off rule changed.
- **Skipped:** raw non-boolean stored values (only reachable by writing straight to the database; the hook now ignores them).

## 2026-12-11: backslashes and invisible characters in website addresses

Suite count goes from 131 to 201 with the new cases.

- **Promise.** The web address check refuses literal backslashes, Unicode format characters, the combining grapheme joiner and the full Unicode tag block. Internationalized text, emoji and percent-encoded backslashes still pass.
- **Gap found.** The check let backslashes through after the scheme separator when the host started normally. It also let invisible characters through, including a BOM that trimming removed.
- **Added (31) in `test/website.test.ts`.** The refusal table covers backslashes in five positions, each listed bidi and zero-width character, a soft hyphen, the combining grapheme joiner, tag code points and a BOM in the path and before the scheme. The acceptance table checks an internationalized host, an accented path, emoji in the query, a percent-encoded backslash and an ordinary address with a query and fragment.
- **Baseline run.** Running the table values against `src/url.ts` directly in Node found 25 failures before the fix. The backslash right after the scheme was already refused and all five acceptance cases passed. All 31 pass with the fix. Vitest and tsc were run afterwards: 201 tests passed. A security review on 2026-12-11 found host-only gaps; 38 more refuse cases and 4 keep cases cover them (a second review pass added the NFKC check) (see the host rule in `src/url.ts`).

## 2026-12-11: simultaneous dates on a one-time event

Suite: 124 tests before, 131 after.

- **Promise.** With MongoDB transactions, one create or move onto an empty one-time event succeeds. Competing requests get the existing one-date refusal or a 409.
- **Gap found.** Concurrent requests could each count zero dates and commit separate date writes.
- **Added (7) in `test/guards.test.ts`.** Two and four simultaneous creates, a move racing a create, a bulk move of two dates to one one-time event (found in review: one bulk save runs every date's hooks at once, so the database can't see the claims conflict; a per-request guard covers it), simultaneous creates on reusable and recurring events, and the existing sequential refusal. The create races also check the parent document and version count.
- **Baseline run.** With `src/collections.ts` put back, the two and four create races and the move race fail (extra dates on the event); the reusable, recurring and sequential tests pass either way, as they should.

## 2026-12-08: the website field (K892)

Suite: 118 tests before, 124 after (`npm test`).

- **Promises.** An event's `website` holds only an `http://` or `https://` address with no user name or password, from every write. A value stored before that reads back as null everywhere, and the next save clears it.
- **Gaps found.** Payload skips `validate` on draft saves, and events keep drafts, so a draft create or edit stored any value. The old pattern also let an address with sign-in details through on a published save. Nothing checked the read side.
- **Added (6), in `test/website.test.ts`.** The check itself; Local API create, draft create, edit, draft edit and bulk edit, as a user and as server code; REST create, draft create, edit, draft and autosave edits and bulk edits; GraphQL create, edit and draft edit; a value planted straight in the database (row and versions) read as null through find, findByID, drafts, versions, REST signed in and out, and GraphQL single and list; the next save clears it, and `findSimilar` never compares it.
- **Failed first.** With `src/collections.ts` put back, 5 of the 6 fail.
- **Skipped.** The admin screens (they use the same field), PostgreSQL and SQLite, and a real site.

## 2026-12-08: third security review (K1138)

Suite: 113 tests before, 118 after (`npm test`).

- **Promises.** A rule's answer that names only a blank or odd value grants nothing and never gives a 500. A query-scoped save is written only inside a live transaction, checked again after the site's own hooks. A refusal never says "wasn't saved" about a save it couldn't undo.
- **Gaps found.** `like: ''`, `contains: ''` and `greater_than: ''` counted as queries. `equals: []` and `equals: {}` reached the database and gave a 500. A made-up transaction id passed. A site hook's failed nested write could end the transaction after the check, and the after-save refusal still said "wasn't saved" with the save kept.
- **Added (5), in `test/site-scope.test.ts`.** A curator with no sites under `like: ''`, `contains: ''` and `greater_than: ''` can't edit a site B event, single, bulk or REST; a site `beforeChange` hook whose failed nested write ends the transaction, with a field hook moving the site, gets a 403 with nothing written; a transaction lost after the last check gets a 500 saying the save may have been kept; a made-up id, a made-up id behind a promise, and a finished id each count as none, for an event edit and a date create; `equals: []`, `equals: {}` and `not_equals: ['a']` are a clean 403 by the Local API and REST. The query-shape test gained the blank and odd cases, and the "any site" forms that still count.
- **Failed first.** With `src/` put back to `fb42f1c`, all 5 new tests and the query-shape test failed.
- **Probe.** The third-review probe, rerun: blank shapes refused, made-up and finished transaction ids refused with nothing stored, the transaction-killing hook refused with nothing stored. Its nested restore from a hook is now refused too: it calls the test's own Payload instance inside a REST request served by another instance, which holds no session for that transaction, so it would have written outside it.
- **Skipped.** PostgreSQL and SQLite (the session lookup is written for any adapter with a `sessions` map, but only MongoDB is run here), GraphQL writes of dates, the admin screens, and a real site.

## 2026-12-08: second security review (K1138)

Suite: 104 tests before, 113 after (`npm test`).

- **Promises.** The plugin's own writes for a person get the same scope checks as that person. A query-scoped save is never written without a transaction to undo it. A nested delete from a site hook asks `protectDate`. Blank values in a rule's answer grant nothing. A save that leaves a polymorphic field alone isn't refused for it. Nothing in `context` skips redoing dates.
- **Gaps found.** Split, merge and rule-change writes skipped both scope checks because they carried the plugin's mark. Without a transaction the after-save refusal left the save in place. Deletes passed a hook's marked request straight through. `in: [undefined]`, `in: ['']` and `equals: ''` counted. Relationship values compared by their raw shape. `eventsSkipSync` was a context key.
- **Added (9).** In `test/site-scope.test.ts`: a split with a hook moving the new event to site B, undone whole; a merge with the hook moving the kept event, undone; a curator's rule change with a hook putting the new dates on a site B event, undone with the old dates kept; a nightly top-up still making dates; `disableTransaction` refusing a curator's event edit, event create, date create and date edit with nothing written, while a platform admin and server code save; a nested delete of a protected date from a hook on the plugin's mirror write refused by `protectDate`; a rename and an edit under a `place.value` rule allowed and a move of the value refused; a skip-sync context flag not stopping a rule change from redoing dates. In the new `test/no-transactions.test.ts`, on a single MongoDB server: a curator's create, edit and date create refused before writing, a platform admin's edit and server code's date saved. The query-shape test gained `null`, `undefined`, empty-string and non-list cases.
- **Failed first.** With `src/` put back to `d0d74fa`, 9 of the new or changed tests failed. The top-up test passed (it guards the trusted path).
- **Probes.** Both second-review probes (`r2`, `r2-notx`) rerun: split and merge refused with nothing stored on site B, the nested protected delete refused, blank-value shapes refused, and every scoped write on the single server refused with nothing stored.
- **Skipped.** GraphQL writes of dates, PostgreSQL and SQLite, the admin screens, a real site, and two date creates at once on a one-time event (tracked on its own).

## 2026-12-08: after the security review (K1138)

Suite: 93 tests before, 104 after (`npm test`).

- **Promises.** A site hook running after the plugin's check can't put an event or a date outside the caller's scope. Nothing a caller passes marks a write as the plugin's, and a nested save from a hook is checked as the user. A query that limits nothing is a no. A list is inside only when every value is. A value of the wrong shape is refused before the database.
- **Gaps found.** The check ran before the field hooks. The plugin's mark was a `context` key that a caller could pass and a nested call inherited. `{ or: [] }`, `{ and: [] }` and `{ site: {} }` counted as queries. A list matched if any value did. A list sent for a text field reached MongoDB and gave a 500.
- **Added (11), in `test/site-scope.test.ts`.**
  - After-save (4): a field hook that moves an event to site B, for a Local API edit, REST edit, REST draft and REST and Local API creates, with no version left on site B; a bulk edit through the Local API and REST undone whole; a field hook that moves a date to a site B event, on create (Local API and REST) and on an edit; the same hooks for a curator of both sites and for server code with no user.
  - The plugin's mark (3): `context: { eventsInternal: true }` from a curator doesn't skip the scope on events or dates, the locked fields or the source; a site date hook that makes a nested save with its request during the plugin's own date writes is checked as the curator; a curator's recurring event by REST makes rule dates on site A, a rule change redoes them, and a split works.
  - Queries (2): a curator with no sites under `{ or: [] }` can't add, move or delete dates on site B events or rename one (Local API and REST); empty and degenerate shapes aren't queries, and real ones still are.
  - Values (2): a list or object for the text site is a 404 by the Local API and REST; a list field is inside only when every value is, on create and edit.
  - Changed: the query reader's unit test now expects lists to match only when every value does.
- **Moved off the context flag.** `test/child-req.test.ts` reads the mark through `isPluginWrite` and `isPluginReq`, and `test/events.test.ts` writes its plugin-made dates through `asPlugin`.
- **Failed first.** With `src/` put back to `b188e14`, 10 of the new or changed tests failed. The 2 that passed check that allowed callers and the plugin's own writes still work.
- **Also run.** Whitehat's `lintDirectory` on `src` (pass) and `runContextLeakCheck` on a recurring create, a rule change, "not a duplicate", merge, split, `syncDates` and `topUpRecurring` (all pass).
- **Skipped.** A database without transactions (the after-save check can't undo there; documented), GraphQL writes of dates, PostgreSQL and SQLite, the admin screens, and a real site.

## 2026-12-08: what is saved stays inside the write scope (K1138)

Suite: 75 tests before, 93 after (`npm test`; all new ones in `test/site-scope.test.ts`, its own in-memory MongoDB replica set, made-up events and users, driven through the Local API, Payload's REST handler with signed-in tokens, and GraphQL).

- **Promise.** A caller whose write rule answers with a query can't save an event outside it, or add or move a date onto an event outside it, by any path. Server code that skips access with no user is trusted; nothing in `req.context` can claim that.
- **Gap found.** The query only limited which saved documents a caller could reach. Creates, and the new values of an edit, a duplicate or a restore, weren't checked, and neither was the event a date joins.
- **Added (18).**
  - Events (12): a site A curator creating on site B or with no site (Local API, published and draft); moving their own event to site B or to no site (published and draft, no version kept); REST create, draft create, edit, draft, autosave and bulk edit; a Local API bulk edit; GraphQL create and edit, and an own-site GraphQL edit; a duplicate onto site B by REST and the Local API, and an ordinary duplicate; a restore onto site B by the Local API and REST, an own-site restore, and a curator of both sites restoring it; skipped access with a curator passed (create and edit), a context flag, and server code with no user; a no-user caller with access checked held to what the rule allows without a user; own-site creates and edits by the Local API and REST with the caller's `context` left as it was; a curator of both sites and a platform admin moving events between sites; a rule that throws at the check, an operator the plugin can't read on a changed field (refused) and on an unchanged one (asked of the database), and an `or` query.
  - Dates (4): a site A curator adding a date to a site B event (Local API, REST, skipped access with a user); moving their own date onto a site B event (Local API, REST, Local API and REST bulk); a missing event and one outside the scope answering the same 404 body; own-site dates, moves between own events, a curator of both sites moving across them, a platform admin, and server code with no user.
  - The query reader (2): each operator on single values, lists and loaded relationships, and every shape it can't read counted as outside.
- **Failed first.** With `src/collections.ts` put back to `5e901ed`, 13 of the 18 failed. The 5 that passed check normal flows (own site, both sites) and the query reader, which is new code.
- **Skipped.** GraphQL writes of dates (the same collection hook as REST, which is covered), PostgreSQL and SQLite, the admin screens, and a real site. Endpoints (merge, arrange) aren't retested here: they write as the plugin, after their own scope check, which `test/access-scoped.test.ts` covers.

## 2026-12-08: duplicates and restores (K1137, third review)

Suite: 72 tests before, 75 after (`npm test`; all three in `test/guards.test.ts`).

- **Promise.** No path adds a "not a duplicate" mark to an event the caller may not change: saves, bulk updates, duplicates and restores alike, and nothing in `req.context` can switch the check off.
- **Gaps found.** A duplicate counted the source event's marks as already there and mirrored them unchecked. A restore read the skipped-access record from `req.context`, which a caller could set.
- **Added (3).** A site A curator duplicating an event marked against a site B event is refused by REST and the Local API, with no new event and no new mark; a duplicate whose marks are all on the curator's own site still works and marks both; a restore with no user, access checked, a rule allowing anonymous site A writes and `context: { eventsAccessSkipped: true }` is a 404, as is the same flag on an ordinary save and a server-side restore with no user.
- **Failed first.** On `41d59fa`, the duplicate test and the restore test failed; the same-site duplicate passed (it guards the normal flow).
- **Skipped.** The admin's duplicate and restore buttons (they call the same operations), and a nested call reusing a request (each create or update gets its own copy, so there's nothing shared to test).

## 2026-12-08: review fixes after the request-context change (K1137)

Suite: 52 tests before, 72 after (`npm test`; the new file is `test/guards.test.ts`, against a real Payload 3.92 and an in-memory MongoDB replica set, with made-up events and users, driven through the Local API and through Payload's own REST handler with signed-in tokens).

- **Promises.** "Not a duplicate" is written on both events, so it only names events the caller may change. `protectDate` only lets a date go on `null`. The fields only Events sets (`source`, `edited`, `slot` and `generatedBy` on dates; `formerSlugs`, `ruleSummary` and `ruleFingerprint` on events) can't be written by anyone else. Two saves at the same moment answer 409 or succeed, never 500.
- **Gaps found.** The reciprocal "not a duplicate" write had no scope check. `protectDate` let any falsy answer through. Nothing stopped a request from writing the plugin-only fields. A MongoDB write conflict between two saves was answered 500.
- **Added (20).**
  - Scope (6): a site A curator naming a site B event through the Local API (create, edit and a mixed list), REST (create and edit) and bulk updates (Local API and REST) is refused, and neither event changes; a curator of both sites links across them; a site A curator still links site A events by save, REST and the endpoint; server code that skips access still links.
  - After a second review (5): a rule that answers per event id (true only for the caller's own events) still refuses a site A curator naming a site B event, by REST and the Local API, and allows a site A one; a rule that throws after its first answer refuses with nothing written; skipping access with a curator passed still checks the curator, and with no user links; a single id where a list belongs is a 400 with nothing written; a bulk update naming one event from two leaves it listing both.
  - Plugin-only fields (3): a new date sent with them is saved as hand-made, by REST and the Local API; an edit of a rule-made date keeps them and is marked edited; an event's old addresses and rule summary can't be written, and the owner of an address keeps it.
  - `protectDate` (3): `false`, `0`, `''`, `undefined`, `'true'` and `{}` each refuse deleting a date (Local API and REST) and its event, moving a date and a merge plan, and keep rule-made dates through a rule change; `null` lets each go.
  - Saves at the same moment (3): four rule changes to one event at once over REST, two deletes, two merges and three "not a duplicate" marks at once, each answering only 200, 201, 404 or 409, with one consistent set of dates after; and a unit test of the conflict check and both collections' error hooks.
- **Failed first.** With `src/` put back to `b3574fd` (and two small exports added so the file loads), 17 of the 20 failed. The 3 that passed are the ones that check normal flows still work (both sites, same site, server code). On the first fix (`b622898`), 4 of the 5 later tests failed; the one that passed is the curator-with-skipped-access guard. With the per-event queue taken out, the bulk test fails. With the fixes, all 20 passed in three runs in a row.
- **Skipped.** GraphQL writes (they run the same collection hooks as REST), PostgreSQL and SQLite (no write conflicts of this kind to map), the admin screens, and a site. The same-moment tests can't force a conflict every run; the unit test covers the 409 answer itself.

## 2026-12-08: the plugin's own writes on their own request (K892)

Suite: 48 tests before, 52 after (`npm test`).

- **Promise.** Dates the rule makes, moves or removes are never marked edited and never ask `protectDate`; changing the rule redoes future dates; the caller's `req.context` is left as it was.
- **Gap found.** `asPlugin` set `eventsInternal` on the caller's request and put it back in `finally`, and the "not a duplicate" saves passed `context: { eventsSkipSync: true }` with the caller's request, which Payload leaves set on it. Nothing tested two events sharing a request.
- **Added.** `test/child-req.test.ts`. Two unit tests of `asPlugin` (a held call keeps its mark while a sibling runs; the caller's user, transaction and context object are kept). Two tests against an in-memory MongoDB with transactions off: a bulk update of two recurring events on one request, with each event's first date delete held at a gate so the first finishes while the second is held, checks that every delete ran as the plugin's, both events got new dates, and the caller never saw the mark; and a rule change saved with "not a duplicate" still redoes the dates. All four fail on the code before this change; with the visibility checks removed, the bulk test still fails there (the held event's later deletes ran unmarked).
- **Skipped.** The admin's bulk update (the test drives the same operation through the local API), PostgreSQL and SQLite, Arrange dates and merge running beside other writes (they now use the same helper, and the existing tests cover what they do), and parallel writes inside one MongoDB transaction, which MongoDB refuses.

## 2026-11-26: sweep after the transaction fix

Suite: 38 tests before, 48 after (`npm test`, real Payload 3.92 and in-memory MongoDB for four files, a made-up Payload for `test/transactions.test.ts`; made-up events and users, no site).

- **Promises.** From the README, `docs/decisions.md` and the changelog since the last entry (0.2.1 is the only release since):
  1. 0.2.1: a find that can run inside a request’s transaction passes `pagination: false`, so no count is sent beside it.
  2. Visitors and signed-in people read published events and dates only. Drafts are for those the write rule lets in, and only where it lets them.
  3. Write access fails closed: admin users only by default, and only `true` or a non-empty query counts.
  4. A query from the write rule scopes the endpoints (404 when an event is outside it).
  5. Copied fields always come from the event.
  6. Merge and split show a plan first, run in one transaction as the signed-in person, and refuse a protected date.
  7. Old addresses lead to the merged event and aren’t reused.
  8. A default timezone that the field can’t hold is refused at start-up, and `UTC` works with none set.
  9. Repeat rules, top-up, appearances and drop-off, geocoding, near-me, duplicates, calendar files, fixed choices, the GraphQL schema.
- **Covered.**
  - 1: `test/transactions.test.ts`: "asks once, without a count, when the address is current", "asks twice, both without a count, when the address is a merged-away one", "asks twice, both without a count, when nothing has the address", "still asks for one row only, as the request’s user", "findSimilar: the events list and the same-venue dates", "nearbyDates", "arrangeDates and mergeEvents: each event’s dates, when planning", "syncDates: the dates a rule made, read from a save hook’s request".
  - 2: `test/events.test.ts`: "shows visitors only published events and their dates, and refuses their writes", "shows a member only published events and their dates, and staff the drafts too", "reads as the request’s user in eventBySlug, nearbyDates and a date’s calendar file, so a visitor finds no draft". `test/access-default.test.ts`: "shows a member published events only, and an admin the drafts".
  - 3: `test/access-default.test.ts`: "refuses a member of a second auth collection: no create, edit or delete, and no endpoint", "answers someone not signed in with 401", "lets a user of the admin collection change events and use the endpoints". `test/access-scoped.test.ts`: "refuses every endpoint with 403, never a 500, and changes nothing", "refuses collection writes with 403 and shows no drafts, without a 500".
  - 4: `test/access-scoped.test.ts`: "lets a curator of site A arrange an event of site A, and not one of site B", "lets a curator merge site A events, and refuses any merge that touches site B, either way round", "lets a platform admin (true) work on any site, and refuses a member (false) with 403".
  - 5: `test/events.test.ts`: "always takes them from the event: a date can’t claim another site, on create, on an edit or by moving".
  - 6: `test/events.test.ts`: "plans first, then splits dates into new events, keeping each date’s id", "refuses a split that would move a protected date, or a date the rule would remake", "changes nothing when a merge fails partway: the whole transaction is undone".
  - 7: `test/events.test.ts`: "merges single events into one reusable event whose address the old ones lead to".
  - 8: `test/default-timezone.test.ts`, both tests.
  - 9: `test/rules.test.ts` and the rest of `test/events.test.ts`, as mapped in the 2026-11-09 entries below.
- **Gaps added.** 10 tests.
  - `test/transactions.test.ts` (8, new file). A made-up Payload records every `find`; each one that carries a `req` must pass `pagination: false`. Four tests drive `eventBySlug`, the only code 0.2.1 changed: a current address (one find), a merged-away address (two finds) and no match (two finds), plus one that the limit of 1 and the request’s user still go through. Four more guard the other finds that take a request and already passed it: `findSimilar`, `nearbyDates`, the dates lookup under `arrangeDates` and `mergeEvents`, and `syncDates`.
  - **Failed first.** With `src/tools.ts` put back to the commit before the fix (`git show 150f075^:src/tools.ts`), `npx vitest run test/transactions.test.ts` gave 3 failed, 5 passed: the three `eventBySlug` lookups, each "expected undefined to be false". With the fix restored, 8 passed.
  - `test/events.test.ts`: "reads as the request’s user in eventBySlug, nearbyDates and a date’s calendar file, so a visitor finds no draft". Until now `eventBySlug` and `nearbyDates` were only called with no request, where they read everything, and the date calendar file had no test of its own. A draft event and its date: a visitor’s request gets nothing from all three (404 for the file), and staff get them.
  - `test/events.test.ts`: "changes nothing when a merge fails partway: the whole transaction is undone". The removal of the old event is made to fail once, after the dates have moved. The merge rejects, and both events, their dates, the reusable mark and the old addresses are as they were.
  - **Mutation checks.** 4, each a Python string replace undone with `git checkout`, and each fails its new test: `eventBySlug` overriding access when it has a request, `nearbyDates` doing the same, the date calendar file overriding access, and merge running with no transaction.
- **Gaps skipped.**
  - The race itself. It needs a real replica set and luck (about 1 in 7 where it was found), and a test that fails now and then proves little. The tests check its cause.
  - Finds inside the collection hooks (`src/collections.ts`) and the endpoints’ own lookups (`src/index.ts`). 0.2.1 didn’t change them, they already pass `pagination: false`, and a made-up Payload can’t reach a hook. A rule over all source is the lint’s job.
  - `findByID` and `count`. Neither sends a second query beside itself.
  - How Payload applies an access answer, and how its Mongo adapter starts, commits and ends a transaction. Framework internals, used through the real thing in four of the five files.
  - A split failing partway. It goes through the same `withTransaction` as merge, which the new rollback test and its mutation check cover.
  - Organizer suggestions, drag and drop by mouse and a real screen reader, as in the 2026-11-09 entries.
- **For the lead.**
  - `findSimilar` reads with `overrideAccess: !opts.req?.user`, so a request with nobody signed in reads every event, drafts included. The `/similar` endpoint checks the write rule first, so it isn’t reachable there, but a site calling the exported function with a visitor’s request would get draft names back. `eventBySlug` and `nearbyDates` use `!opts.req`. Not changed or pinned by a test here, since it may be meant.
  - The README’s status line still says 36 tests, and its Access section still calls the 2026-11-11 change unreleased. It shipped in 0.2.0.

## 2026-11-11: the default timezone is always valid

- **The change.** `src/fields.ts`: the timezone list starts with `UTC`, which `Intl.supportedValuesOf('timeZone')` leaves out. `src/index.ts`: a `defaultTimezone` outside the list is refused at start-up.
- **Tests.** `test/default-timezone.test.ts`: with no `defaultTimezone`, a one-time event, its date, and a repeating event with its made dates all save in `UTC`; `Mars/Olympus_Mons` is refused at start-up with the message, `Europe/London` isn't. `test/access-default.test.ts` no longer needs its timezone workaround comment.
- **Mutation checks.** 4, each a Python string replace restored byte for byte (SHA-256 checked); all 4 fail the new tests: `UTC` left out of the list (start-up refusal), the start-up check removed, both together (the save fails validation), and the default changed to `Etc/UTC`.
- **Closes** the note for the lead in the entry below.

## 2026-11-11: write access fails closed, and a query scopes the endpoints

Suite: 27 tests before, 36 after (`npx vitest run`, real Payload 3.92, in-memory MongoDB, made-up events and users; no site).

- **The change.** `src/access.ts`: `adminUsersOnly` (the default write rule: the user's collection equals `admin.user`), `asWhere` (a plain object with at least one key), `writeScope` (exactly `true`, a real query, or nothing; a throw is nothing) and `strictWrite` (what Payload gets as create, update and delete access). Draft reads use `writeScope` too. The endpoints' `mayWrite` takes the event ids a request names; with a query, it loads them through it (`{ and: [{ id: { in } }, query] }`) and answers 404 unless every one is inside.
- **Tests.** `test/access-default.test.ts` (no `access` option, `users` plus a second auth collection `members`): a member can't create, edit or delete, or use merge, arrange, not-duplicate, similar or the rule preview (403, nothing changed); a member sees no drafts and an admin does; signed out is 401; an admin user writes and merges. `test/access-scoped.test.ts` (a rule answering `true` for a platform admin, `{ site: { in } }` for a curator, `false` for a member): a curator arranges and merges site A's events; arranging site B's, and every merge that touches site B (into, from, both, or mixed), is 404 with nothing changed; not-duplicate across sites is 404; a platform admin merges site B; a member is 403. Six non-answers (`1`, `'yes'`, `{}`, an array, a throw, a rejection): every endpoint is 403 and collection create, update and delete are 403 (never a 500), no drafts shown; a real query still scopes draft reads.
- **Mutation checks.** 15, each a Python string replace restored byte for byte (SHA-256 checked); all 15 fail the suite: the old default in the collections and in the endpoints; `adminUsersOnly` without the collection check; truthy answers passing; errors rethrown; an empty `{}` or an array taken as a query; the raw answer handed to collection access; draft reads taking any truthy answer; the endpoint skipping the event check under a query, checking only the first event, or leaving the query out of the lookup; merge not checking `from`; arrange not checking its event; not-duplicate not checking the other event.
- **Skipped.** The exported `arrangeDates` and `mergeEvents` functions don't gate themselves: they run as the request's user through Payload's access, and a site calling them directly decides who may. The `/:id/ics` endpoints read through Payload's read access and are unchanged.
- **For the lead.** The plugin's own default `defaultTimezone`, `UTC`, isn't in the timezone field's list (`Intl.supportedValuesOf('timeZone')` here has no `UTC`), so with no `defaultTimezone` creating any event fails validation. The new default-access test sets a timezone to get past it; not fixed here.

## 2026-11-09: fixed choices (field audit)

`test/events.test.ts` gains 1 (24 in all).

| Promise | Test |
| --- | --- |
| Start times only in 15-minute steps; venue countries only as known codes; the organizer stays free text | events: "takes start times only in 15-minute steps…" |

Not covered by a test: the organizer suggestions, which are a browser list fed from the signed-in person's own events. Checked in a browser on a local copy of a site instead: two earlier organizers offered, new text accepted, axe 0 on the field.

## 2026-11-09: core built

`test/rules.test.ts` (7) and `test/events.test.ts` (14), on Payload 3.92 with in-memory MongoDB and made-up events on two made-up sites.

| Promise | Test |
| --- | --- |
| The owner's every-other-month 3rd Thursday; plain-English summary; RFC text with DTSTART on the first real date | rules: "does the owner's example" |
| 7 pm stays 7 pm across daylight saving; spring-forward gap; fall-back repeat | rules: "keeps a 7 pm meeting…", "moves a time skipped…" |
| Last weekday of a month; months without the 31st; ends by date or count | rules |
| A year of dates in the event's timezone, with the site and appearance carried; top-up makes nothing twice | events: "makes a year of dates…" |
| A rule change redoes only untouched future dates; edited, protected, hand-made and past dates stay; turning recurring off | events: "redoes untouched future dates…" |
| Half-built rules can't be published | events: "refuses to publish…" |
| One-time events have one date; `appearsByDefault` | events: "lets a one-time event…" |
| Drop-off needs an appearance; appearances off per site | events: "needs an appearance…" |
| Geocoding on venue change only; a typed point kept; the usual venue copied | events: "looks up the venue's point…" |
| Slugs unique per site; deleting an event deletes its dates unless one is protected | events: "gives each event a slug…" |
| Visitors see only published events and their dates, can't write, and can't use the tools | events: "access" |
| Duplicates by name, organizer, website, venue; the right question; "not a duplicate" remembered | events: "duplicates" |
| Split plans first, keeps date ids, all-individual; refuses protected and rule-made dates | events: "merge and split" |
| Merge moves dates, removes the old events, old addresses redirect and aren't reused; refuses across sites | events: "merges single events…" |
| Near-me nearest first; drop-off only inside the window, with an appearance and drop-off, and not canceled | events: "near me and drop-off" |
| Calendar files: rule plus changed dates, escaping, folding at 75 octets | events: "calendar files" |

- Gaps skipped: the `preview-rule`, `similar` and `not-duplicate` endpoints are thin wrappers over tested functions. They'll be covered with the admin screens that call them.
- Browser pass, 2026-11-09, on a local copy of a real site with made-up events (Playwright + axe, WCAG 2.2 AA):
  - The live preview follows a weekday change before saving. The dates list shows the made dates.
  - A split plan is refused for a rule-made date. Merge moves the dates, removes the old event and keeps its address.
  - The duplicate warning appears while typing a name, and "It's a different event" clears it.
  - The calendar file's DTSTART is the first real 3rd Thursday.
  - axe: 0 on all three panels.
  - Fixed on the way: rrule loading under a bundler (Node and Next resolve it differently), and singular wording in the merge summary.
- Not tested: drag and drop by mouse (the "Move to" list was used), a real screen reader.

## 2026-12-13 (K1299)

Covered: `appearances.enabled` answers other than an exact true (text, number, object, null, nothing) and a throw turn the fields off; an update cannot tick the appearance or drop-off while it says no. 4 new tests in `test/enabled-strict.test.ts`, all failing before the change. Not covered: the admin screens (no UI change).
Review round: an update that left the box alone wiped a stored tick while enabled said no (Payload passes the merged document to the hook), so it now compares with the stored value; a test covers an unrelated edit on a ticked date, with a throwing enabled. An enabled that is not a function now stops start-up (1 more test). Not covered: dropOffDates still lists stored appearances where enabled says no (on main, own task).
Second review round: a stored drop-off was also cleared by an unrelated edit while enabled said no; it now stays, and only a new tick is undone (1 more test).
