import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type CollectionConfig, type Config, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { events, type EventDoc } from '../src/index.js'
import { asPlugin } from '../src/sync.js'

// Payload runs a bulk update's documents in parallel on one request. These tests hold one event's date work open at a
// gate and check that the other event can't see or clear its mark, that each still runs as the plugin, and that the
// caller's request.context is left alone. Made-up events, their own database, transactions off so two events can
// write on one request at once.

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  let reach!: () => void
  const reached = new Promise<void>((resolve) => (reach = resolve))
  return { open, opened, reach, reached }
}

/** While set, the first two events whose dates are deleted are held, each at its own gate, on their first delete. */
let holding: { first: ReturnType<typeof gate>; second: ReturnType<typeof gate>; events: string[] } | null = null
/** What each date delete saw as the plugin's mark, after any hold. */
const seen: { event: string; internal: boolean }[] = []
/** Events whose dates the plugin has finished regenerating. */
const synced: string[] = []
const syncedOnce = new Map<string, () => void>()

const gateDates =
  (): ((c: Config) => Config) =>
  (c) => ({
    ...c,
    collections: c.collections!.map((col: CollectionConfig) =>
      col.slug !== 'event-dates'
        ? col
        : {
            ...col,
            hooks: {
              ...col.hooks,
              beforeDelete: [
                async ({ id, req }) => {
                  const date = (await req.payload.findByID({ collection: 'event-dates' as never, id, depth: 0, overrideAccess: true, req })) as Doc
                  const event = String(date.event)
                  if (holding && !holding.events.includes(event) && holding.events.length < 2) {
                    holding.events.push(event)
                    const g = holding.events.length === 1 ? holding.first : holding.second
                    g.reach()
                    await g.opened
                  }
                  seen.push({ event, internal: req.context?.eventsInternal === true })
                },
                ...(col.hooks?.beforeDelete ?? []),
              ],
            },
          },
    ),
  })

let payload: Payload
let mongo: MongoMemoryReplSet

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    key: 'child-req',
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('child-req'), transactionOptions: false }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      admin: { user: 'users' },
      plugins: [
        events({
          media: false,
          defaultTimezone: 'America/Phoenix',
          onEvent: ({ type, ...rest }) => {
            if (type !== 'dates-generated') return
            const id = String((rest as { event: string }).event)
            synced.push(id)
            syncedOnce.get(id)?.()
          },
        }),
        gateDates(),
      ],
    }),
  })
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10)
const monthly = { every: 1, unit: 'month', monthly: 'weekdayOfMonth', setPos: '3', weekday: 'TH', time: '19:00', durationMinutes: 120, ends: 'never', timezone: 'America/Phoenix', from: day(0) }
const mkEvent = (name: string, data: Doc = {}) => payload.create({ collection: 'events', data: { _status: 'published', name, ...data } as never, draft: false }) as unknown as Promise<EventDoc>
const datesOf = async (event: unknown) =>
  (await payload.find({ collection: 'event-dates', where: { event: { equals: event } }, limit: 0, pagination: false, depth: 0 })).docs as unknown as Doc[]
const sharedReq = () => ({ context: { host: 'kept' } }) as unknown as PayloadRequest

describe('asPlugin', () => {
  it('marks only its own request, so a sibling can neither see nor clear the mark', async () => {
    const req = sharedReq()
    const g = gate()
    const order: string[] = []
    const a = asPlugin(req, async (r) => {
      order.push(`a: ${r.context.eventsInternal}`)
      g.reach()
      await g.opened
      order.push(`a after b: ${r.context.eventsInternal}`)
    })
    await g.reached
    expect(req.context.eventsInternal).toBeUndefined()
    await asPlugin(req, async (r) => void order.push(`b: ${r.context.eventsInternal}`))
    expect(req.context.eventsInternal).toBeUndefined()
    g.open()
    await a
    expect(order).toEqual(['a: true', 'b: true', 'a after b: true'])
    expect(req.context).toEqual({ host: 'kept' })
  })

  it('keeps the caller’s user and transaction, and leaves the caller’s context object as it was', async () => {
    const context = { host: 'kept' }
    const req = { context, transactionID: 'tx-1', user: { id: 'u1' } } as unknown as PayloadRequest
    await asPlugin(req, async (r) => {
      expect(r!.transactionID).toBe('tx-1')
      expect(r!.user).toEqual({ id: 'u1' })
      r!.context.extra = 'nested call'
    })
    expect(req.context).toBe(context)
    expect(context).toEqual({ host: 'kept' })
  })
})

describe('a bulk update of two recurring events on one request', () => {
  it('redoes each event’s dates as the plugin, while the other is held open', async () => {
    const a = await mkEvent('Gate club A', { recurring: true, rule: monthly })
    const b = await mkEvent('Gate club B', { recurring: true, rule: monthly })
    const before = { a: (await datesOf(a.id)).length, b: (await datesOf(b.id)).length }
    expect(before.a).toBeGreaterThan(0)
    seen.length = 0
    synced.length = 0
    holding = { first: gate(), second: gate(), events: [] }
    const req = sharedReq()
    const bulk = payload.update({ collection: 'events', where: { id: { in: [a.id, b.id] } }, data: { rule: { ...monthly, time: '18:30' } } as never, req })
    // One event starts deleting its old dates first and is held; then the other starts and is held. The first
    // finishes while the second is still held, so a mark put back on the shared request would clear the second's.
    await holding.first.reached
    await holding.second.reached
    expect(req.context.eventsInternal).toBeUndefined()
    const [first] = holding.events
    const firstDone = new Promise<void>((resolve) => syncedOnce.set(first!, resolve))
    holding.first.open()
    await firstDone
    expect(req.context.eventsInternal).toBeUndefined()
    holding.second.open()
    await bulk
    holding = null
    syncedOnce.clear()

    expect(synced.sort()).toEqual([String(a.id), String(b.id)].sort())
    for (const e of [a, b]) {
      expect(seen.filter((s) => s.event === String(e.id)).length).toBe(e === a ? before.a : before.b)
      expect(seen.filter((s) => s.event === String(e.id)).every((s) => s.internal)).toBe(true)
      const dates = await datesOf(e.id)
      expect(dates.length).toBeGreaterThan(0)
      expect(dates.every((d) => d.edited !== true && d.source === 'rule')).toBe(true)
    }
    expect(req.context).toEqual({ host: 'kept' })
  })

  it('still redoes an event’s dates when the same save also marks another event as not a duplicate', async () => {
    const a = await mkEvent('Gate meetup A', { recurring: true, rule: monthly })
    const b = await mkEvent('Gate meetup B')
    const req = sharedReq()
    const updated = (await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id], rule: { ...monthly, time: '18:30' } } as never, req, depth: 0 })) as unknown as EventDoc
    const dates = await datesOf(a.id)
    expect(dates.length).toBeGreaterThan(0)
    expect(dates.every((d) => d.generatedBy === updated.ruleFingerprint)).toBe(true)
    const other = (await payload.findByID({ collection: 'events', id: b.id, depth: 0 })) as unknown as EventDoc
    expect((other.notDuplicateOf ?? []).map(String)).toEqual([String(a.id)])
    expect(req.context).toEqual({ host: 'kept' })
  })
})
