import { createLocalReq, type Payload, type PayloadRequest } from 'payload'

import { pluginReq } from './request.js'
import { occurrences, ruleFingerprint, ruleProblems, type RepeatRule } from './rules.js'
import type { EventDateDoc, EventDoc, ResolvedEventsOptions } from './types.js'

export const eventsOptions = (payload: Payload) => payload.config.custom?.events as ResolvedEventsOptions
export const idOf = (v: unknown) => String(v && typeof v === 'object' && 'id' in v ? (v as { id: unknown }).id : v)

/** YYYY-MM-DD from a stored day-only date (Payload keeps those at 12:00 UTC) or a plain day string. */
export const dayOf = (v: unknown) => {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v
  if (!v) return ''
  const d = new Date(v as string)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)
}

/** The stored rule group as a RepeatRule, or null when it isn't complete. */
export function ruleOf(stored: Partial<Record<string, unknown>> | null | undefined, fallbackTz: string): RepeatRule | null {
  if (!stored) return null
  const rule = {
    every: Number(stored.every ?? 1),
    unit: stored.unit as RepeatRule['unit'],
    weekdays: (stored.weekdays as RepeatRule['weekdays']) ?? null,
    monthly: (stored.monthly as RepeatRule['monthly']) ?? null,
    monthDay: stored.monthDay == null ? null : Number(stored.monthDay),
    setPos: stored.setPos == null || stored.setPos === '' ? null : (Number(stored.setPos) as RepeatRule['setPos']),
    weekday: (stored.weekday as RepeatRule['weekday']) ?? null,
    from: dayOf(stored.from),
    time: String(stored.time ?? '').trim(),
    durationMinutes: Number(stored.durationMinutes ?? 0),
    ends: (stored.ends as RepeatRule['ends']) ?? 'never',
    until: stored.until ? dayOf(stored.until) : null,
    count: stored.count == null ? null : Number(stored.count),
    timezone: String(stored.timezone ?? fallbackTz),
  } satisfies RepeatRule
  return ruleProblems(rule).length ? null : rule
}

/**
 * Runs `fn` marked as the plugin's own work (no "edited" marks, no protection prompts), on a request of its own. The
 * caller's request, and any sibling document running in parallel on it, never sees the mark. The mark is kept in the
 * plugin's memory, never in `req.context`, so a caller can't set it and a nested call from a hook doesn't inherit it.
 */
export async function asPlugin<T, R extends PayloadRequest | undefined>(req: R, fn: (req: R) => Promise<T>): Promise<T> {
  if (!req) return fn(req)
  return fn(pluginReq(req) as R)
}

/**
 * True when the event is live (its main document is published) and its newest version is an unpublished draft. A
 * draft save never writes the main document, so the live event stays as it was until the draft is published.
 */
export async function hasDraftOverLive(req: PayloadRequest, collection: string, id: string | number): Promise<boolean> {
  const live = (await req.payload.db.findOne({ collection, where: { id: { equals: id } }, req })) as { _status?: string } | null
  if (live?._status !== 'published') return false
  const { docs } = await req.payload.db.findVersions({ collection, where: { and: [{ parent: { equals: id } }, { latest: { equals: true } }] }, sort: '-updatedAt', limit: 1, pagination: false, req })
  return (docs[0] as { version?: { _status?: string } } | undefined)?.version?._status === 'draft'
}

/**
 * Saves fields only the plugin sets on an event (the not-a-duplicate marks, old addresses, reusable, recurring)
 * without changing whether it's published or what it says. A save without `draft` starts from the newest version,
 * so on an event with an unpublished draft it would put that draft live. There, the fields are saved on the draft
 * (with the usual access and hooks) and written onto the live event as they are, so both have them. `data` can be
 * worked out from each copy (a list to add to, say), so neither copy takes the other's list.
 */
export async function updateEventFields(
  req: PayloadRequest,
  args: { id: string | number; data: Record<string, unknown> | ((current: EventDoc) => Record<string, unknown>); overrideAccess: boolean; user?: PayloadRequest['user'] },
) {
  const o = eventsOptions(req.payload)
  const dataFrom = async (draft: boolean) =>
    typeof args.data === 'function' ? args.data((await req.payload.findByID({ collection: o.events as never, id: args.id, depth: 0, overrideAccess: true, draft, req })) as unknown as EventDoc) : args.data
  const common = { collection: o.events as never, id: args.id, depth: 0, overrideAccess: args.overrideAccess, ...(args.user !== undefined ? { user: args.user } : {}), req }
  if (!(await hasDraftOverLive(req, o.events, args.id))) return req.payload.update({ ...common, data: (await dataFrom(true)) as never })
  await req.payload.update({ ...common, data: (await dataFrom(true)) as never, draft: true })
  await req.payload.db.updateOne({ collection: o.events, id: args.id, data: await dataFrom(false), req, returning: false })
}

/** Said when `protectDate` answers something other than a reason or `null`. */
export const UNCLEAR_PROTECTION = 'the site’s check for this date didn’t give a clear answer.'

/**
 * Asks the site's `protectDate` about a date. Only an exact `null` lets the change go ahead; a reason is passed on,
 * and any other answer (`false`, `0`, `''`, `undefined`, an object) is treated as a refusal, so a check that goes
 * wrong keeps the date rather than losing it. A thrown error is passed on and stops the change.
 */
export async function protection(o: Pick<ResolvedEventsOptions, 'protectDate'>, args: { req: PayloadRequest; date: EventDateDoc; action: 'delete' | 'move' }): Promise<string | null> {
  if (!o.protectDate) return null
  const answer: unknown = await o.protectDate(args)
  if (answer === null) return null
  return typeof answer === 'string' && answer.trim() ? answer.trim() : UNCLEAR_PROTECTION
}

/**
 * Makes a recurring event's dates match its rule, up to the horizon. Future dates the rule made and nobody edited
 * are redone when the rule changes; past dates, hand-made dates, edited dates and protected dates are never
 * touched. An event that stops recurring (or is unpublished) loses its future generated dates the same way.
 */
export async function syncDates(payload: Payload, event: EventDoc, opts: { now?: Date; req?: PayloadRequest } = {}) {
  const o = eventsOptions(payload)
  const now = opts.now ?? new Date()
  // Without a request (a nightly job, say) the plugin makes one, so its own writes are still marked as its own.
  const base = opts.req ?? ((await createLocalReq({}, payload)) as PayloadRequest)
  const rule = event.recurring && event._status !== 'draft' ? ruleOf(event.rule, o.defaultTimezone) : null
  const fp = rule ? ruleFingerprint(rule) : null
  const { docs } = await payload.find({
    collection: o.dates as never,
    where: { and: [{ event: { equals: event.id } }, { source: { equals: 'rule' } }, { starts: { greater_than_equal: now.toISOString() } }] },
    limit: 0,
    depth: 0,
    overrideAccess: true,
    pagination: false,
    req: base,
  })
  const future = docs as unknown as (EventDateDoc & { slot?: string; generatedBy?: string })[]
  let removed = 0
  let created = 0
  await asPlugin(base, async (req) => {
    for (const d of future) {
      if (d.edited || (fp && d.generatedBy === fp)) continue
      // The site's check gets the caller's request, not the plugin's marked one.
      if (await protection(o, { req: base, date: d, action: 'delete' })) continue
      await payload.delete({ collection: o.dates as never, id: d.id, overrideAccess: true, req })
      removed++
    }
    if (!rule) return
    // Slots already taken, by a generated date of this rule, edited or not (an edited date keeps its original slot).
    const taken = new Set(future.filter((d) => d.generatedBy === fp || d.edited).map((d) => d.slot))
    const horizon = new Date(now)
    horizon.setUTCMonth(horizon.getUTCMonth() + o.horizonMonths)
    for (const occ of occurrences(rule, { after: now, before: horizon })) {
      const slot = occ.starts.toISOString()
      if (taken.has(slot)) continue
      const copied = Object.fromEntries(o.copyToDates.map((f) => [f, (event as Record<string, unknown>)[f]]).filter(([, v]) => v !== undefined))
      await payload.create({
        collection: o.dates as never,
        data: { ...copied, event: event.id, starts: slot, ends: occ.ends.toISOString(), timezone: rule.timezone, source: 'rule', slot, generatedBy: fp, status: 'scheduled' } as never,
        overrideAccess: true,
        req,
      })
      created++
    }
  })
  if (created || removed) await o.onEvent?.({ type: 'dates-generated', payload, event: String(event.id), created, removed })
  return { created, removed }
}

/** For a nightly job: tops up every published recurring event to the horizon. */
export async function topUpRecurring(payload: Payload, opts: { now?: Date } = {}) {
  const o = eventsOptions(payload)
  const { docs } = await payload.find({ collection: o.events as never, where: { and: [{ recurring: { equals: true } }, { _status: { equals: 'published' } }] }, limit: 0, depth: 0, overrideAccess: true, pagination: false })
  let created = 0
  for (const e of docs as unknown as EventDoc[]) created += (await syncDates(payload, e, opts)).created
  return { events: docs.length, created }
}
