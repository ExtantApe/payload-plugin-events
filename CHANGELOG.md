# Changelog

## Unreleased

- **The website check refuses backslashes and invisible Unicode characters.** It rejects Unicode format characters, the combining grapheme joiner and the Unicode tag block. Old values containing any of these characters or a backslash read back as null on reads that run the field's `afterRead` hook and are cleared on the next save.

## 0.3.0 (2026-12-11)

- **One-time events keep one date during concurrent saves.** With MongoDB transactions, competing creates and moves write the same parent event in their own transactions. A temporary database marker is removed before commit, keeping event timestamps, drafts and versions intact and bypassing event hooks and audit paths. Reusable and recurring events skip the parent write. Without a transaction, the sequential check still applies.

  A bulk save that moves two dates to one one-time event is also held to one date, by a per-request guard. Tested: 131 tests pass (7 new, in `test/guards.test.ts`), typecheck and the leak check. With `src/collections.ts` put back, the two and four create races and the move race fail; the bulk move gave two dates on the previous code too. Not tested: PostgreSQL or SQLite, where simultaneous saves can still both pass the check.

- **An event's website holds a web address only.** The website check didn't run on draft and autosave saves, and it let an address with a user name or password in it through. The field now takes only an `http://` or `https://` address with neither, on every save, drafts, autosaves, bulk edits and server code included, and trims spaces around it. Reads that run the field's `afterRead` hook return `null` for an old invalid website value. Until the next save clears it from the event, `payload.findDistinct` can return it and a `where` filter on `website` can match it, and earlier versions of the event keep it until they are pruned. The error now reads "Use a web address that starts with https:// or http://, with no user name or password in it." A host name with no dot in it, such as `localhost`, is now accepted, as in the other plugins that hold web addresses.

Tested: 124 tests pass (6 new, in `test/website.test.ts`), typecheck, build and the leak check. With `src/collections.ts` put back, 5 of the new tests fail; a probe on the previous code stored every unsafe value tried through a draft create or draft edit, and an address with sign-in details through a published save. Covered: Local API create, edit, draft and bulk saves (as a user and as server code), REST create, edit, draft, autosave and bulk edits, GraphQL create, edit and draft edit, and reads through find, findByID, drafts, versions, REST (signed in and out) and GraphQL. Not tested: the admin screens, PostgreSQL or SQLite, or a real site.

- **A query from the write rule also covers what is saved.** When `access.write` answers with a query, the event as it would be saved must be inside it, on create, edit, draft and autosave saves, bulk edits, duplicates and restores. A new date, or a date moved to another event, must join an event inside it. Anything else is a 404 and nothing is written. A missing event and one outside the query give the same answer. Server code that skips access and passes no user saves as before. Server code that skips access but passes a user is checked as that user, and a restore is always checked as the request's user, so server code restoring an event with no user now gets a 404 unless the write rule allows it without one. Where the write changes a field the query names, the plugin works the query out itself and understands `equals`, `not_equals`, `in`, `not_in`, `exists`, `and` and `or` on top-level fields; any other condition on a changed field is a no. Conditions on fields the write leaves alone are asked of the database.

Tested: 93 tests pass (18 new, in `test/site-scope.test.ts`), typecheck, build, the leak check and Whitehat's source lint. 13 of the new tests fail on the code before this change (5e901ed); the other 5 check that normal flows still work and that the query reader reads what it should. Covered: the Local API with access checked (with and without a user) and skipped (with and without a user), REST create, edit, drafts, autosave and bulk edits, GraphQL create and edit of events, duplicates, restores, and dates created and moved by the Local API, REST and bulk edits. Not tested: GraphQL writes of dates, PostgreSQL or SQLite, the admin screens, or a real site.

- **The saved result is checked too (review).** The same check runs again on the saved event or date, after the site's own field and collection hooks, inside the save's transaction, and a refusal undoes the save. A bulk edit with one refused document is refused whole, since Payload would otherwise keep the rest of its transaction. This needs transactions.
- **Only the plugin can mark its own writes.** The mark that lets the plugin write its own fields and skip `protectDate` and the scope checks is now kept in the plugin's memory. `context: { eventsInternal: true }` from a caller does nothing, and a save a site hook makes with the request it was given is checked as the user. `protectDate` gets the caller's request.
- **Queries that limit nothing are a no.** An empty `or` or `and`, an empty condition on a field, an `undefined` value, or an operator Payload doesn't have no longer count as a query from the write rule, so a curator with no sites gets 403.
- **Lists and odd values.** A field with many values is inside `equals` or `in` only when every value is. A list or an object sent for a field that holds one value is a 404, where it reached the database and gave a 500.
- **Limits, now in the README.** A curator creating an event with no site gets a 404. A rule that answers `true` isn't checked against what is saved, so it must read `data` itself. A query on a nested path or a polymorphic relationship value, or one whose field a later hook sets, refuses saves that change that field.

Tested: 104 tests pass (11 more in `test/site-scope.test.ts`, and the plugin-mark tests in `test/child-req.test.ts` and `test/events.test.ts` moved off the context flag), typecheck, build, the leak check, Whitehat's source lint and its context-leak check on a recurring create, a rule change, "not a duplicate", merge, split, `syncDates` and `topUpRecurring`. 10 of the new or changed tests in `test/site-scope.test.ts` fail on b188e14. Not tested: a database without transactions, GraphQL writes of dates, PostgreSQL or SQLite, the admin screens, or a real site.

- **The plugin's own writes for a person are checked as that person (second review).** A split, a merge, a "not a duplicate" mirror write and the dates a rule change makes, when a signed-in person caused them, go through both scope checks as that person. Only server code with no user, such as `topUpRecurring`, is trusted. The plugin's mark now only lets a write set its own fields and skip `protectDate`.
- **No transaction, no scoped save.** When the write rule answers with a query and the save has no transaction (a single MongoDB server, or `disableTransaction: true`), the save is refused with a 403 before anything is written. A rule answering `true` and server code with no user save as before.
- **A delete from a site hook during the plugin's own write asks `protectDate`.** Hooks get an unmarked copy of the request for deletes and reads too, so a nested call never inherits the plugin's mark.
- **`null`, `undefined` and empty strings don't count in `equals`, `in` or `all`**, and `in` must be a list. MongoDB reads `undefined` as `null`, and both would grant every event with no site.
- **A rename under a rule on a polymorphic value goes through.** Relationship values now compare by collection and id, so a save that leaves the field alone isn't counted as changing it.
- **`eventsSkipSync` in `context` does nothing.** The plugin marks those saves in its own memory, so a caller can't skip redoing a recurring event's dates and a nested call doesn't inherit it.

Tested: 113 tests pass (8 new in `test/site-scope.test.ts`, 1 in the new `test/no-transactions.test.ts`, against a single MongoDB server; the query-shape test gained cases), typecheck, build, the leak check, Whitehat's source lint and its context-leak check (recurring create, rule change, "not a duplicate", merge, split, `syncDates`, `topUpRecurring`), and both second-review probes, with and without a replica set. 9 of the new or changed tests fail on d0d74fa. Not tested: GraphQL writes of dates, PostgreSQL or SQLite, the admin screens, or a real site.

- **Blank and odd values in any condition don't count (third review).** `null`, `undefined` or an empty string as the value of any operator (`like: ''`, `contains: ''`, `greater_than: ''` and the rest) makes the rule's answer a no, and so does a list or object where one value belongs (`equals: []` gave a 500). `not_equals: ''` or `null`, `not_in: [null]` and `exists` still count, as a site's explicit "any site".
- **A transaction must be real and still running.** A transaction id counts only if the database holds a live session for it, so a made-up or finished id is none. A field hook re-checks just before the write, after the site's own hooks, so a site hook whose failed nested write ends the transaction gets a 403 with nothing written. If the transaction ends later still, the after-save refusal answers 500 saying the save may have been kept, and logs an error, where it used to say "wasn't saved".

Tested: 118 tests pass (5 new in `test/site-scope.test.ts`, and the query-shape test gained cases), typecheck, build, the leak check, Whitehat's source lint and context-leak check, and the third-review probe. All 5 new tests and the query-shape test fail on fb42f1c. Not tested: GraphQL writes of dates, PostgreSQL or SQLite (their sessions map isn't exercised here), the admin screens, or a real site.

- **"Not a duplicate" only names events you may change.** Marking an event as not a duplicate of another also marks the other one. Before anything is saved, the write rule is now asked about each event named, by its id, and the event must be inside any query it answers. A refusal, any other answer or an error is a 404, and neither event changes. This holds for the Local API, REST and bulk updates alike. Server code that skips access and passes no user (the Local API default) links any events as before. Server code that skips access but passes a user is checked as that user.
- **Duplicates and restores are checked too.** Duplicating an event checks every "not a duplicate" mark it carries, and restoring a version that brings marks back is always checked as the request's user. Server code restoring such a version with no user gets a 404 unless the write rule allows it without one.
- **"Not a duplicate" takes a list.** A single id sent on its own is a 400, where it was a 500.
- **Bulk "not a duplicate" keeps every mark.** Two events of one bulk update naming the same event both end up on its list. Before, the last write won.
- **`protectDate` fails closed.** Only an exact `null` lets a date be deleted or moved. A reason refuses with that reason, and any other answer (`false`, `0`, `''`, `undefined`, an object) refuses with a plain message. Sites whose check returns `undefined` for "fine" must return `null`.
- **Fields only Events sets can't be written by others.** On dates: `source`, `edited`, `slot` and `generatedBy`. On events: `formerSlugs`, `ruleSummary` and `ruleFingerprint`. A value sent through REST, GraphQL or the Local API is dropped: a new record starts without it and an edit keeps what was there. `syncDates` without a request now makes one of its own, so its dates are still marked as the plugin's.
- **Two saves at the same moment answer 409.** When MongoDB aborts one of two clashing saves, the REST answer is now a 409 asking to reload and try again, where it used to be a 500.
- **Docs:** the README and `docs/decisions.md` now explain `eventsInternal`, the context flag the plugin uses for its own writes, and who can set it.

Tested: 75 tests pass (23 new, in `test/guards.test.ts`), typecheck, build, the leak check and Whitehat's source lint. 19 of the new tests fail on the code before these changes (b3574fd). Not tested: GraphQL writes, PostgreSQL or SQLite, the admin screens, or a real site, and the same-moment tests can't force a clash on every run.

- **Give internal calls their own request context.** Events marks the date writes it makes itself, so they don't count as edits and don't ask `protectDate`, and it marks the event saves that shouldn't redo dates. It used to set those marks on the request it was given: one put back afterwards, the other left there by Payload. Payload runs a bulk update's documents in parallel on one request, so one event's dates could be written without the mark when another event finished first, and an event whose save also marked another event as not a duplicate skipped redoing its own dates. Each of these calls now runs on its own copy of the request, with the same user, locale and transaction, and the caller's `req.context` is never changed. Tested: 52 tests pass (4 new), and each new test fails on the code before this change. They hold one event's date work open at a gate during a real bulk update on one request while the other event finishes, and check that every date removed by either event ran as the plugin's, both events got new dates, and the caller's `context` is unchanged afterwards; and that a rule change saved together with "not a duplicate" redoes the dates. Not tested: the bulk update from the admin, PostgreSQL or SQLite, Arrange dates or merge running in parallel with other writes, or parallel writes inside one MongoDB transaction (MongoDB refuses parallel work on one session, so the parallel tests run with transactions off).

- **Tests only (2026-11-26 audit).** A new `test/transactions.test.ts` checks that every find made with a request passes `pagination: false`, and fails on the source from before 0.2.1. Two more tests: a visitor's request finds no draft through `eventBySlug`, `nearbyDates` or a date's calendar file, and a merge that fails partway changes nothing. No change to the plugin's code.

Tested: 48 tests (10 new), typecheck, 4 mutation checks, and the new transaction tests failing on the pre-fix source. Not tested: the race itself, which isn't reproduced here, and a real site.

## 0.2.1 (2026-11-26)

- **Fix: finds that can run inside a transaction no longer paginate.** A paginated find makes Payload's Mongo adapter send the find and its count together on the request's session. When that is the first query in a transaction, the two race to start it and one can fail with `NoSuchTransaction`. These finds only use the rows, so they now pass `pagination: false`; any limit still applies. Lists that page for people are unchanged.

Tested: 38 tests and the build. Not tested: the race itself, which isn't reproduced here, and a real site.

## 0.2.0 (2026-11-11)

- **Behavior change (2026-11-11): only admin users write by default.** With no `access.write`, any signed-in account of any auth collection, members included, could create, edit and delete events and use the merge and arrange endpoints. Now only users of the admin collection (`admin.user` in the Payload config) can. Sites relying on the old default must pass the option.
- **The write rule's answer is checked, not trusted.** Only `true` (any event) or a non-empty query (only events inside it) counts; any other truthy answer, an empty `{}`, an array, or an error is a no, answered 401 or 403 rather than a 500. This applies to the collection's access, draft reads and the endpoints.
- **A query from the write rule now scopes the endpoints.** Arrange dates, merge and "not a duplicate" load every event they name through the query and answer 404 if one is outside it. Before, a curator of one site could merge or arrange another site's events through them.
- **Fix (2026-11-11): a site with no `defaultTimezone` can create events.** The default, `UTC`, wasn't one of the timezone field's choices (`Intl.supportedValuesOf('timeZone')` leaves it out), so every new event failed validation. `UTC` is now the first choice. A `defaultTimezone` that isn't in the list is refused at start-up with a plain message, instead of failing on the first save.

Tested: 38 tests (2 new, in `test/default-timezone.test.ts`), 4 mutation checks for the timezone fix. Earlier in this release: 36 tests (9 new, in `test/access-default.test.ts` and `test/access-scoped.test.ts`), 15 mutation checks. Not yet tried on a site.

## 0.1.2 (2026-11-10)

Security fixes from a review of 0.1.1.

- **Drafts only for people who may change them.** Any signed-in account could read draft events and their dates. Now drafts are read only by those `access.write` lets in, and only where it lets them; everyone else, signed in or not, reads published ones. With the default write rule (anyone signed in) nothing changes. Pass `access.read` to replace it.
- **A date's copied fields always come from its event.** `copyToDates` values were copied only when the request sent none, so a date could be saved with another site than its event's. They're now replaced on create, on every edit and when a date moves to another event.

Tested: 27 tests (2 new; both fail without the fixes). Not yet tried on a site.

## 0.1.1 (2026-11-10)

- **Fix: sites with GraphQL couldn't build their schema.** A repeat rule's start time was a select field whose values ("19:00") became GraphQL enum names, and a colon isn't allowed in one. Payload refused to build the schema, which broke every GraphQL request on the site. The start time is now stored the same way, as "HH:MM" text, and validated to 15-minute steps. The admin still shows a select of times, through the new `TimeSelect` field component (`/client`). Saved rules don't change.
- New test: the GraphQL schema builds.

Tested: 25 tests, and in a browser on a local copy of a site: the picker lists 96 times, saves "19:00", and the site's GraphQL schema builds.

## 0.1.0 (2026-11-10)

First release, published by hand: events and their dates, repeat rules in each event's timezone, appearances and drop-off, near-me search, the duplicate check, merge and split, and calendar files.
