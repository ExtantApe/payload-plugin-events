import type { MongooseAdapter } from '@payloadcms/db-mongodb'
import { APIError, type Access, type CollectionConfig, type Field, type PayloadRequest, type Where } from 'payload'

import { adminUsersOnly, insideScope, isWriteConflict, strictWrite, writeScope } from './access.js'
import { timezoneField, venueFields, ruleFields } from './fields.js'
import { describeRule, nextOccurrences, ruleFingerprint, ruleProblems } from './rules.js'
import { asPlugin, dayOf, eventsOptions, hasDraftOverLive, idOf, protection, ruleOf, syncDates, updateEventFields } from './sync.js'
import { childReq, isNoSyncReq, isPluginReq, pluginReq } from './request.js'
import { wouldBeInside } from './scope.js'
import { urlField } from './urlField.js'
import type { EventDateDoc, EventDoc, ResolvedEventsOptions, Venue } from './types.js'

/**
 * The requests of the plugin's own creates, updates and deletes, as made by both collections' `beforeOperation` hook
 * from a request the plugin marked (`pluginReq`). Kept here: no `req.context` value counts, and a nested call made from
 * a hook with the hook's request gets a fresh copy that isn't in here.
 */
const pluginOps = new WeakSet<PayloadRequest>()
const internal = (req: PayloadRequest) => pluginOps.has(req)
/** For tests: whether a hook's request is one of the plugin's own writes. */
export const isPluginWrite = internal
const bad = (message: string): never => {
  throw new APIError(message, 400, undefined, true)
}
const slugify = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'event'

/**
 * Fields only Events sets. A value sent by anyone else, through REST, GraphQL or the Local API, is dropped: a new
 * record starts without it and an edit keeps what was there. Only the plugin's own writes set them.
 */
const EVENT_LOCKED = ['ruleSummary', 'ruleFingerprint', 'formerSlugs']
const DATE_LOCKED = ['source', 'edited', 'slot', 'generatedBy']
/** The live event before a save, per request and event id, for saves whose newest version was a draft. */
const liveBefore = new WeakMap<PayloadRequest, Map<string, Record<string, unknown>>>()
function recordLiveBefore(req: PayloadRequest, id: unknown, doc: Record<string, unknown> | null) {
  if (!doc) return
  const map = liveBefore.get(req) ?? new Map<string, Record<string, unknown>>()
  map.set(String(id), doc)
  liveBefore.set(req, map)
}
function takeLiveBefore(req: PayloadRequest, id: unknown) {
  const map = liveBefore.get(req)
  const doc = map?.get(String(id))
  map?.delete(String(id))
  return doc
}

function keepLocked(req: PayloadRequest, fields: string[], data: Record<string, unknown>, originalDoc?: Record<string, unknown>) {
  if (internal(req)) return
  for (const f of fields) {
    if (!(f in data)) continue
    if (originalDoc && f in originalDoc) data[f] = originalDoc[f]
    else delete data[f]
  }
}

/**
 * The requests of creates and updates that skipped access, as made by the events collection's `beforeOperation`
 * hook. Kept here, out of reach of callers: nothing in `req.context` can claim it.
 */
const accessSkipped = new WeakSet<PayloadRequest>()

/**
 * Both collections' `beforeOperation` hook. Payload tells only this hook whether access was skipped. It's recorded on
 * the operation's own request, a copy of the caller's, so the caller's `req.context` is never changed and a value
 * passed in is replaced. Every create and update gets a fresh copy, so a nested call that reuses a request never
 * inherits the mark. A restore runs its hooks on the caller's own request, which can't be marked safely, so it's never
 * trusted.
 */
const recordSkippedAccess = ({ args, operation, overrideAccess }: { args: { req: PayloadRequest }; operation: string; overrideAccess?: boolean }) => {
  if (operation === 'restoreVersion') {
    accessSkipped.delete(args.req)
    return args
  }
  const own = isPluginReq(args.req)
  const noSync = isNoSyncReq(args.req)
  const writes = operation === 'create' || operation === 'update'
  // A marked request never reaches a hook, a read's or a delete's included: hooks get a copy, marked only when the
  // plugin itself made the request for this write. A hook's own copy, reused for a nested call, gets a fresh unmarked one.
  const marked = own || noSync || pluginOps.has(args.req) || skipSyncOps.has(args.req)
  if (!writes && !marked) return args
  const req = childReq(args.req)
  if (own && (writes || operation === 'delete')) pluginOps.add(req)
  if (noSync && writes) skipSyncOps.add(req)
  if (writes && overrideAccess === true) accessSkipped.add(req)
  return { ...args, req }
}

/** Saves that don't redo a recurring event's dates, as marked by `beforeOperation` from a request the plugin made. */
const skipSyncOps = new WeakSet<PayloadRequest>()

/**
 * Server code that skipped access and passed no user is trusted, as Payload trusts it. The plugin's own writes made
 * for a user are not: the scope checks apply to them as to that user (2026-12-08).
 */
const trusted = (req: PayloadRequest) => accessSkipped.has(req) && !req.user

/**
 * The live session for a save: the request's transaction id names a session the database adapter holds,
 * and (where the adapter can say) that session is still in a transaction. A made-up id, one already
 * committed or ended, or an adapter with no sessions to look in is no.
 */
const liveSession = async (req: PayloadRequest) => {
  const raw = req.transactionID
  const id = raw instanceof Promise ? await raw : raw
  if (id === undefined || id === null || id === '' || typeof id === 'boolean') return
  const sessions = (req.payload?.db as { sessions?: Record<string, unknown> } | undefined)?.sessions
  const session = sessions?.[String(id)] as { inTransaction?: () => boolean } | undefined
  if (session && (typeof session.inTransaction !== 'function' || session.inTransaction() === true)) return session
}
const inTransaction = async (req: PayloadRequest) => Boolean(await liveSession(req))

/**
 * One-time events a date in this request is joining right now. A bulk save runs every date's hooks at once in one
 * transaction, so two claims in it can't conflict with each other: the second date asking for the same event is refused
 * here, before its count. Released when the date is written, or when its check fails.
 */
const joiningNow = new WeakMap<PayloadRequest, Set<string>>()

async function claimOneTimeDate(req: PayloadRequest, collection: string, eventId: string) {
  if (req.payload.db.name !== 'mongoose') return
  const model = (req.payload.db as Partial<MongooseAdapter>).collections?.[collection]
  if (!model) return
  const session = (await liveSession(req)) as MongooseAdapter['sessions'][string] | undefined
  if (!session) return

  // Competing date saves must both write the parent in their own transactions. Remove the temporary field
  // in this same transaction so it never reaches reads or versions. Model writes skip Payload's event hooks.
  const filter = { _id: eventId }
  const options = { session, strict: false, timestamps: false } as const
  await model.updateOne(filter, { $set: { _payloadPluginEventsDateClaim: true } }, options)
  await model.updateOne(filter, { $unset: { _payloadPluginEventsDateClaim: 1 } }, options)
}
const NO_TRANSACTION = 'This save needs a database transaction for the site’s write rule, and has none, so it wasn’t saved.'
const noTransaction = (): never => {
  throw new APIError(NO_TRANSACTION, 403, undefined, true)
}

/**
 * A save refused after it was written, by the after-save check. A bulk update reports one document's error and still
 * commits the rest of its transaction, so the collection's `afterOperation` hook refuses the whole operation, which
 * undoes the transaction.
 */
const refusedAfterSave = new WeakMap<PayloadRequest, string>()
/**
 * Said when the after-save check refuses a save whose transaction had already ended (a site hook's failed nested write
 * can end it), so the refusal can't undo it. Never "wasn't saved", because it may have been kept.
 */
const KEPT = 'This save went outside what you may change after its database transaction had ended, so it couldn’t be undone and may have been kept. Ask an admin to check it.'
const refuseKept = (req: PayloadRequest): never => {
  req.payload?.logger?.error?.({ msg: `Events: a save outside the caller's write scope couldn't be undone, because its transaction had ended.` })
  throw new APIError(KEPT, 500, undefined, true)
}
const refuseSaved = async (req: PayloadRequest, message: string): Promise<never> => {
  if (!(await inTransaction(req))) return refuseKept(req)
  refusedAfterSave.set(req, message)
  return notFound(message)
}
const refuseWholeOperation = async ({ args, req }: { args: { req?: PayloadRequest }; req?: PayloadRequest }) => {
  for (const r of [args?.req, req]) {
    const message = r && refusedAfterSave.get(r)
    if (message) {
      refusedAfterSave.delete(r!)
      if (!(await inTransaction(r!))) refuseKept(r!)
      notFound(message)
    }
  }
}

const notFound = (message = 'Event not found.'): never => {
  throw new APIError(message, 404, undefined, true)
}
const OUTSIDE = 'This event would be outside what you may change, so it wasn’t saved.'

/** Runs `fn` after any earlier call for the same key has finished, within this server process. */
const queues = new Map<string, Promise<unknown>>()
async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(fn)
  queues.set(key, run)
  try {
    return await run
  } finally {
    if (queues.get(key) === run) queues.delete(key)
  }
}

/** Two saves at the same moment: the one MongoDB aborts gets a 409 to retry, never a 500. */
const conflictAnswer = ({ error }: { error: unknown }) =>
  isWriteConflict(error) ? { status: 409, response: { errors: [{ message: 'Someone else saved this at the same moment. Reload to see where it stands, then try again.' }] } } : undefined

const sameVenue = (a?: Venue | null, b?: Venue | null) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {})
const hasVenue = (v?: Venue | null) => Boolean(v && Object.values(v).some((x) => typeof x === 'string' && x.trim()))

export function eventCollections(o: ResolvedEventsOptions): CollectionConfig[] {
  // Only an exact `true` or a real query from the rule counts; anything else, an error included, is a no (2026-11-11).
  const rule = o.access?.write ?? adminUsersOnly
  const write = strictWrite(rule)
  // Only an exact true from the site's `enabled` turns the fields on. Any other answer, or a throw, is off.
  const appearancesOn = (req: PayloadRequest, data?: unknown) => {
    if (!o.appearances) return false
    if (!o.appearances.enabled) return true
    try {
      return o.appearances.enabled({ req, data }) === true
    } catch {
      return false
    }
  }
  const appearanceLabel = (o.appearances && o.appearances.label) || 'We’ll be there'
  const startTicked = !o.appearances || o.appearances.startTicked !== false

  // Drafts only for people who may change them (where they may); everyone else, signed in or not, reads published.
  const readable =
    (published: Where): Access =>
    async (args) => {
      const w = await writeScope(rule, args)
      if (w === true) return true
      return w ? { or: [w, published] } : published
    }
  /**
   * A site's own `beforeChange` hook runs after the plugin's, and a nested write it makes that fails can end the save's
   * transaction while the save carries on. These field hooks run after every collection hook, just before the write:
   * if a query-scoped save has lost its transaction by then, it's refused before anything is written.
   */
  const guardEventTransaction = async ({ value, req, originalDoc, data }: { value?: unknown; req: PayloadRequest; originalDoc?: Record<string, unknown>; data?: Record<string, unknown> }) => {
    if (trusted(req) || (await inTransaction(req))) return value
    const scope = await writeScope(rule, { req, id: originalDoc?.id, data: { ...originalDoc, ...data } } as never)
    if (scope && scope !== true) noTransaction()
    return value
  }
  const guardDateTransaction = async ({ value, req }: { value?: unknown; req: PayloadRequest }) => {
    if (value == null || trusted(req) || (await inTransaction(req))) return value
    const scope = await writeScope(rule, { req, id: idOf(value) } as never)
    if (scope && scope !== true) noTransaction()
    return value
  }

  const readEvents: Access = o.access?.read ?? readable({ _status: { equals: 'published' } })
  const readDates: Access = o.access?.read ?? readable({ 'event._status': { equals: 'published' } } as Where)

  const events: CollectionConfig = {
    slug: o.events,
    labels: { singular: 'Event', plural: 'Events' },
    admin: { useAsTitle: 'name', group: 'Events', defaultColumns: ['name', 'type', 'reusable', 'recurring', '_status'] },
    versions: { drafts: true },
    access: { read: readEvents, create: write, update: write, delete: write },
    fields: [
      // The last check before the write: field hooks run after every collection `beforeChange` hook, the site's included.
      { name: 'name', type: 'text', required: true, hooks: { beforeChange: [guardEventTransaction] } },
      { name: 'duplicateCheck', type: 'ui', admin: { components: { Field: '@extantape/payload-plugin-events/client#DuplicateCheck' }, condition: (d: Record<string, unknown>) => !d?.id } },
      { name: 'slug', type: 'text', index: true, admin: { position: 'sidebar', description: 'Made from the name if left empty.' } },
      { name: 'type', type: 'select', required: true, defaultValue: 'other', options: o.types, admin: { position: 'sidebar' } },
      { name: 'summary', type: 'textarea' },
      {
        type: 'row',
        fields: [
          urlField('website'),
          { name: 'organizer', type: 'text', admin: { components: { Field: '@extantape/payload-plugin-events/client#OrganizerField' } } },
        ],
      },
      ...(o.media
        ? ([
            { name: 'logo', type: 'upload', relationTo: o.media as never },
            { name: 'logoSource', type: 'text', label: 'Where the logo came from', admin: { description: 'Kept so a logo can be found and removed at once if its owner asks.', condition: (d: Record<string, unknown>) => Boolean(d?.logo) } },
          ] as Field[])
        : []),
      {
        type: 'row',
        fields: [
          { name: 'reusable', type: 'checkbox', label: 'Reusable: held more than once', admin: { description: 'Dates are added as they’re announced.' } },
          { name: 'recurring', type: 'checkbox', label: 'Recurring: repeats on a rule', admin: { description: 'Dates are made from the rule for the next ' + o.horizonMonths + ' months.' } },
        ],
      },
      { name: 'rule', type: 'group', label: 'Repeats', admin: { condition: (d: Record<string, unknown>) => Boolean(d?.recurring) }, fields: ruleFields(o.defaultTimezone) },
      { name: 'rulePreview', type: 'ui', admin: { components: { Field: '@extantape/payload-plugin-events/client#RulePreview' }, condition: (d: Record<string, unknown>) => Boolean(d?.recurring) } },
      { name: 'ruleSummary', type: 'textarea', label: 'In words, with the next dates', admin: { readOnly: true, condition: (d: Record<string, unknown>) => Boolean(d?.recurring) } },
      { name: 'ruleFingerprint', type: 'text', admin: { hidden: true } },
      { name: 'defaultVenue', type: 'group', label: 'Usual venue', admin: { description: 'New dates start with this venue.', condition: (d: Record<string, unknown>) => Boolean(d?.reusable || d?.recurring) }, fields: venueFields },
      ...(o.appearances
        ? ([
            {
              name: 'appearsByDefault',
              type: 'checkbox',
              defaultValue: startTicked,
              label: `New dates start with “${appearanceLabel}” ticked`,
              admin: { condition: (d: Record<string, unknown>) => Boolean(d?.reusable || d?.recurring) },
            },
          ] as Field[])
        : []),
      { name: 'dates', type: 'join', collection: o.dates as never, on: 'event', defaultSort: 'starts', defaultLimit: 20, admin: { description: 'Add a date here and it’s linked to this event.', condition: (d: Record<string, unknown>) => Boolean(d?.id) } },
      { name: 'arrange', type: 'ui', label: 'Arrange dates', admin: { components: { Field: '@extantape/payload-plugin-events/client#ArrangeDates' }, condition: (d: Record<string, unknown>) => Boolean(d?.id) } },
      { name: 'notDuplicateOf', type: 'relationship', relationTo: o.events as never, hasMany: true, admin: { readOnly: true, position: 'sidebar', description: 'Events someone said this is not a copy of.' } },
      { name: 'formerSlugs', type: 'text', hasMany: true, admin: { readOnly: true, position: 'sidebar', description: 'Old addresses that lead here after a merge.' } },
    ],
    hooks: {
      beforeOperation: [recordSkippedAccess as never],
      beforeChange: [
        async ({ data, originalDoc, operation, req }) => {
          keepLocked(req, EVENT_LOCKED, data, originalDoc)
          // "Not a duplicate" is written on both events, so each event newly named must be one the caller may
          // change. Checked here, before anything is written, so a refusal leaves both events as they were.
          if (data.notDuplicateOf != null && !Array.isArray(data.notDuplicateOf)) bad('“Not a duplicate of” takes a list of events.')
          if (!internal(req)) {
            // Only an update has marks already there. A duplicate is a create whose originalDoc is the source event.
            const before = new Set((operation === 'update' ? ((originalDoc?.notDuplicateOf ?? []) as unknown[]) : []).map(idOf))
            const added = [...new Set(((data.notDuplicateOf ?? []) as unknown[]).map(idOf))].filter((x) => !before.has(x) && x !== String(originalDoc?.id))
            // Server code that skipped access and passed no user is trusted, as Payload trusts it. With a user, the
            // check applies even when access was skipped, and a restore is always checked. Each named event gets the rule's own answer about it;
            // a refusal, an odd answer or an error is a 404.
            if (added.length && !trusted(req))
              for (const other of added) {
                const scope = await writeScope(rule, { req, id: other } as never)
                if (!scope || (scope !== true && !(await insideScope(req, o.events, scope, [other])))) throw new APIError('Event not found.', 404, undefined, true)
              }
          }
          if (data.recurring) data.reusable = true
          if (!data.slug && data.name) data.slug = await freeSlug(req, o, slugify(data.name), data, originalDoc?.id)
          else if (data.slug && data.slug !== originalDoc?.slug) data.slug = await freeSlug(req, o, slugify(data.slug), data, originalDoc?.id)
          const merged = { ...originalDoc, ...data }
          if (merged.recurring) {
            const rule = ruleOf(merged.rule, o.defaultTimezone)
            if (!rule) {
              // Drafts may be half-built; publishing needs a whole rule.
              if (merged._status === 'published') bad(`The repeat rule isn’t finished: ${ruleProblems({ ...merged.rule, from: dayOf(merged.rule?.from), until: merged.rule?.until ? dayOf(merged.rule.until) : null, setPos: merged.rule?.setPos ? Number(merged.rule.setPos) : null }).join(' ')}`)
              data.ruleSummary = null
              data.ruleFingerprint = null
            } else {
              const next = nextOccurrences(rule, 6)
              const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: rule.timezone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
              data.ruleSummary = `${describeRule(rule)} (${rule.timezone}).${next.length ? `\nNext: ${next.map((n) => fmt.format(n.starts)).join(' · ')}` : '\nNo more dates.'}`
              data.ruleFingerprint = ruleFingerprint(rule)
            }
          }
          // The event as it would be saved must be inside the caller's write scope. Payload applies a query from the
          // rule to the event already there, never to a new event or to an edit's new values, so it's checked here,
          // before anything is written. A restore is always checked as the request's user.
          if (!trusted(req)) {
            const saved = operation === 'update' && originalDoc?.id !== undefined ? { id: originalDoc.id, doc: originalDoc as Record<string, unknown> } : undefined
            const result = saved ? { ...saved.doc, ...data } : data
            const scope = await writeScope(rule, { req, id: saved?.id, data: result } as never)
            // A query is checked again after the save, which can only undo a refusal inside a transaction. Without one
            // (a database with no transactions, or `disableTransaction`), the save is refused before anything is written.
            if (scope && scope !== true && !(await inTransaction(req))) noTransaction()
            if (!scope || (scope !== true && !(await wouldBeInside(req, o.events, scope, result, saved)))) notFound(OUTSIDE)
          }
          // With a draft as the newest version, the live event can differ from originalDoc; afterChange needs it.
          if (operation === 'update' && originalDoc?._status === 'draft' && originalDoc.id !== undefined)
            recordLiveBefore(req, originalDoc.id, await req.payload.db.findOne({ collection: o.events, where: { id: { equals: originalDoc.id } }, req }))
          return data
        },
      ],
      afterChange: [
        async ({ doc, previousDoc, operation, req }) => {
          // The event as saved, after every field hook and the site's own hooks, must still be inside the caller's
          // write scope. Checked before anything else here, inside the save's transaction, so a refusal undoes the save
          // and leaves no mirror marks or dates.
          if (!trusted(req)) {
            const saved = operation === 'update' && previousDoc?.id !== undefined ? { id: doc.id, doc: previousDoc as Record<string, unknown> } : undefined
            const scope = await writeScope(rule, { req, id: doc.id, data: doc } as never)
            if (!scope || (scope !== true && !(await wouldBeInside(req, o.events, scope, doc as Record<string, unknown>, saved)))) await refuseSaved(req, OUTSIDE)
          }
          // "Not a duplicate" holds both ways. The plugin's own mirror write doesn't mirror again.
          const before = new Set((previousDoc?.notDuplicateOf ?? []).map(idOf))
          if (!internal(req))
            for (const other of (doc.notDuplicateOf ?? []).map(idOf).filter((x: string) => !before.has(x)))
              // One at a time per event, so two events of a bulk update naming the same one both end up on its list.
              await oneAtATime(other, async () => {
                const e = (await req.payload.findByID({ collection: o.events as never, id: other, depth: 0, overrideAccess: true, draft: true, disableErrors: true, req })) as EventDoc | null
                // Checked in beforeChange against the caller's own scope; this write is the plugin's.
                if (e)
                  await updateEventFields(pluginReq(req, { skipSync: true }), {
                    id: other,
                    data: (cur) => ({ notDuplicateOf: [...new Set([...(cur.notDuplicateOf ?? []).map(idOf), String(doc.id)])] }),
                    overrideAccess: true,
                  })
              })
          if (skipSyncOps.has(req)) return doc
          // Dates follow the live event, so compare with the live event as it was before this save. When the newest
          // version was a draft, previousDoc is that draft, not what was live.
          const was = takeLiveBefore(req, doc.id) ?? previousDoc
          const changed = doc.ruleFingerprint !== was?.ruleFingerprint || doc.recurring !== was?.recurring || doc._status !== was?._status
          // A draft saved over a published event changes nothing live, so the dates keep following the published
          // event until the draft is published. An unpublish writes the event itself, so it still clears them.
          if (changed && (doc.recurring || was?.recurring) && !(doc._status === 'draft' && (await hasDraftOverLive(req, o.events, doc.id))))
            await syncDates(req.payload, doc as EventDoc, { req })
          return doc
        },
      ],
      beforeDelete: [
        async ({ id, req }) => {
          const { docs } = await req.payload.find({ collection: o.dates as never, where: { event: { equals: id } }, limit: 0, depth: 0, overrideAccess: true, pagination: false, req })
          for (const d of docs as unknown as EventDateDoc[]) {
            const why = await protection(o, { req, date: d, action: 'delete' })
            if (why) bad(`This event can’t be deleted: ${why}`)
          }
        },
      ],
      afterOperation: [refuseWholeOperation as never],
      afterError: [conflictAnswer],
      afterDelete: [
        async ({ id, req }) => {
          await asPlugin(req, (r) => req.payload.delete({ collection: o.dates as never, where: { event: { equals: id } }, overrideAccess: true, req: r }))
        },
      ],
    },
  }

  const dates: CollectionConfig = {
    slug: o.dates,
    labels: { singular: 'Event date', plural: 'Event dates' },
    admin: { useAsTitle: 'title', group: 'Events', defaultColumns: ['title', 'starts', 'status', ...(o.appearances ? ['appearance', 'dropOff'] : [])] },
    access: { read: readDates, create: write, update: write, delete: write },
    fields: [
      { name: 'event', type: 'relationship', relationTo: o.events as never, required: true, index: true, hooks: { beforeChange: [guardDateTransaction] } },
      { name: 'title', type: 'text', admin: { readOnly: true, description: 'Made from the event’s name and the date.' } },
      {
        type: 'row',
        fields: [
          { name: 'starts', type: 'date', required: true, index: true, admin: { date: { pickerAppearance: 'dayAndTime' } } },
          { name: 'ends', type: 'date', admin: { date: { pickerAppearance: 'dayAndTime' } } },
        ],
      },
      timezoneField('timezone', o.defaultTimezone),
      {
        name: 'status',
        type: 'select',
        defaultValue: 'scheduled',
        options: [
          { label: 'Scheduled', value: 'scheduled' },
          { label: 'Canceled', value: 'canceled' },
          { label: 'Postponed', value: 'postponed' },
        ],
        admin: { position: 'sidebar' },
      },
      ...(o.appearances
        ? ([
            { name: 'appearance', type: 'checkbox', label: appearanceLabel, admin: { position: 'sidebar' } },
            {
              name: 'dropOff',
              type: 'checkbox',
              label: 'Drop-off here',
              admin: { position: 'sidebar', description: `Only with “${appearanceLabel}”: someone has to be there.`, condition: (d: Record<string, unknown>) => Boolean(d?.appearance) },
            },
          ] as Field[])
        : []),
      { name: 'venue', type: 'group', fields: venueFields },
      { name: 'location', type: 'point', admin: { description: 'Found from the postal code when the venue changes. Longitude, latitude.' } },
      {
        type: 'row',
        fields: [
          { name: 'capacity', type: 'number', min: 0 },
          { name: 'full', type: 'checkbox', label: 'Full' },
        ],
      },
      { name: 'notes', type: 'textarea' },
      {
        name: 'source',
        type: 'select',
        defaultValue: 'manual',
        options: [
          { label: 'Entered by hand', value: 'manual' },
          { label: 'Made from the repeat rule', value: 'rule' },
        ],
        admin: { readOnly: true, position: 'sidebar' },
      },
      { name: 'edited', type: 'checkbox', admin: { readOnly: true, position: 'sidebar', description: 'A made date someone changed: the rule leaves it alone.', condition: (d: Record<string, unknown>) => d?.source === 'rule' } },
      { name: 'slot', type: 'text', admin: { hidden: true } },
      { name: 'generatedBy', type: 'text', admin: { hidden: true } },
    ],
    hooks: {
      beforeOperation: [recordSkippedAccess as never],
      beforeChange: [
        async ({ data, originalDoc, operation, req }) => {
          keepLocked(req, DATE_LOCKED, data, originalDoc)
          if (operation === 'create' && !internal(req)) data.source = 'manual'
          const merged = { ...originalDoc, ...data } as EventDateDoc
          const eventId = idOf(merged.event)
          // A date takes its event's copied fields (the site, say), so a new date, or one moving to another event, must
          // join an event the caller may change. Asked before the event is looked up, so a missing event and one
          // outside the scope give the same 404.
          const joining = operation === 'create' || idOf(originalDoc?.event) !== eventId
          if (merged.event != null && !trusted(req) && (joining || !(await inTransaction(req)))) {
            const scope = await writeScope(rule, { req, id: eventId } as never)
            // As for events: the after-save check needs a transaction to undo a refusal, so without one a query refuses.
            if (scope && scope !== true && !(await inTransaction(req))) noTransaction()
            if (joining && (!scope || (scope !== true && !(await insideScope(req, o.events, scope, [eventId]))))) notFound()
          }
          const event = (await req.payload.findByID({ collection: o.events as never, id: eventId, depth: 0, overrideAccess: true, draft: true, disableErrors: true, req })) as EventDoc | null
          if (!event) bad('Choose the event this date belongs to.')
          const own = !internal(req)

          if (operation === 'update' && originalDoc && idOf(originalDoc.event) !== eventId && own) {
            const why = await protection(o, { req, date: originalDoc as EventDateDoc, action: 'move' })
            if (why) bad(`This date can’t move to another event: ${why}`)
          }
          // Copied fields (the site, say) always come from the event, never from the request: a date can't claim
          // another site, on create, on an edit or by moving to another event.
          for (const f of o.copyToDates) if ((event as Record<string, unknown>)[f] !== undefined) data[f] = (event as Record<string, unknown>)[f]
          if (joining && !event!.reusable && !event!.recurring) {
            const oneDate = 'A one-time event has one date. Tick “Reusable” on the event to add more.'
            const busy = joiningNow.get(req) ?? new Set<string>()
            joiningNow.set(req, busy)
            if (busy.has(String(eventId))) bad(oneDate)
            busy.add(String(eventId))
            try {
              const others = await req.payload.count({ collection: o.dates as never, where: { and: [{ event: { equals: eventId } }, ...(originalDoc?.id ? [{ id: { not_equals: originalDoc.id } }] : [])] }, overrideAccess: true, req })
              if (others.totalDocs > 0) bad(oneDate)
              await claimOneTimeDate(req, o.events, eventId)
            } catch (error) {
              busy.delete(String(eventId))
              throw error
            }
          }
          if (operation === 'create') {
            if (!data.timezone) data.timezone = event!.rule?.timezone ?? o.defaultTimezone
            if (!hasVenue(data.venue) && hasVenue(event!.defaultVenue)) data.venue = event!.defaultVenue
            if (o.appearances && data.appearance == null && (event!.reusable || event!.recurring) && appearancesOn(req, data)) data.appearance = typeof event!.appearsByDefault === 'boolean' ? event!.appearsByDefault : startTicked
          }
          if (merged.ends && new Date(merged.ends) < new Date(merged.starts)) bad('The end is before the start.')
          if (o.appearances) {
            const appearance = data.appearance ?? originalDoc?.appearance
            if (!appearancesOn(req, data)) {
              // On create the box starts off. On an update, ticking it is undone, but what was stored stays: Payload
              // hands this hook the whole merged document, so `data.appearance` is the stored value when the edit left it out.
              if (operation === 'create' || (data.appearance && originalDoc?.appearance !== true)) data.appearance = false
              if (operation === 'create' || (data.dropOff && originalDoc?.dropOff !== true)) data.dropOff = false
            } else if ((data.dropOff ?? originalDoc?.dropOff) && !appearance) {
              // Newly ticking drop-off without anyone there is refused; turning the appearance off just ends drop-off.
              const newlyTicked = data.dropOff === true && originalDoc?.dropOff !== true
              if (own && newlyTicked) bad('Drop-off needs someone there: tick “' + appearanceLabel + '” first.')
              data.dropOff = false
            }
          }
          if (own && operation === 'update' && originalDoc?.source === 'rule') data.edited = true
          // A new or changed venue gets its point looked up, unless the person typed a point themselves.
          const venue = (data.venue ?? originalDoc?.venue) as Venue | undefined
          const venueChanged = operation === 'create' || !sameVenue(venue, originalDoc?.venue)
          const pointTyped = Array.isArray(data.location) && JSON.stringify(data.location) !== JSON.stringify(originalDoc?.location ?? null)
          if (o.geocode && venueChanged && hasVenue(venue) && !pointTyped) {
            const p = await o.geocode({ venue: venue!, req })
            data.location = p ? [p.lng, p.lat] : null
          }
          const tz = (data.timezone ?? originalDoc?.timezone ?? o.defaultTimezone) as string
          data.title = `${event!.name} · ${new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(merged.starts))}`
          return data
        },
      ],
      afterChange: [
        // The event the date ended up on, after every field hook and the site's own hooks, must be one the caller may
        // change. Inside the save's transaction, so a refusal undoes it.
        async ({ doc, previousDoc, operation, req }) => {
          const eventId = idOf(doc.event)
          joiningNow.get(req)?.delete(String(eventId))
          if (!trusted(req) && (operation === 'create' || idOf(previousDoc?.event) !== eventId)) {
            const scope = doc.event == null ? null : await writeScope(rule, { req, id: eventId } as never)
            if (!scope || (scope !== true && !(await insideScope(req, o.events, scope, [eventId])))) await refuseSaved(req, 'Event not found.')
          }
          return doc
        },
      ],
      afterOperation: [refuseWholeOperation as never],
      beforeDelete: [
        async ({ id, req }) => {
          if (internal(req) || !o.protectDate) return
          const date = (await req.payload.findByID({ collection: o.dates as never, id, depth: 0, overrideAccess: true, req })) as unknown as EventDateDoc
          const why = await protection(o, { req, date, action: 'delete' })
          if (why) bad(`This date can’t be deleted: ${why}`)
        },
      ],
      afterError: [conflictAnswer],
    },
  }

  return [events, dates]
}

/** A slug nobody else in the same scope (the `copyToDates` fields, e.g. the site) has, as a slug or a former one. */
async function freeSlug(req: PayloadRequest, o: ResolvedEventsOptions, wanted: string, data: Record<string, unknown>, selfId?: unknown) {
  const scope = o.copyToDates.filter((f) => data[f] !== undefined).map((f) => ({ [f]: { equals: idOf(data[f]) } }))
  for (let n = 1; n < 100; n++) {
    const slug = n === 1 ? wanted : `${wanted}-${n}`
    const taken = await req.payload.count({
      collection: o.events as never,
      where: { and: [...scope, { or: [{ slug: { equals: slug } }, { formerSlugs: { equals: slug } }] }, ...(selfId ? [{ id: { not_equals: selfId } }] : [])] } as never,
      overrideAccess: true,
      req,
    })
    if (!taken.totalDocs) return slug
  }
  return `${wanted}-${Date.now()}`
}

export { eventsOptions }
