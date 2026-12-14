import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { events, type EventDateDoc, type EventDoc } from '../src/index.js'

/** `appearances.enabled` answers: only an exact true turns the fields on, and off also holds on an update (K1299). */
let payload: Payload
let mongo: MongoMemoryReplSet
let answer: unknown = true

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      admin: { user: 'users' },
      db: mongooseAdapter({ url: mongo.getUri('events-enabled-strict'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [events({ media: false, appearances: { enabled: () => { if (answer === 'throw') throw new Error('the site check failed'); return answer as boolean } } })],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const mkEvent = (data: Record<string, unknown>) => payload.create({ collection: 'events', data: { _status: 'published', ...data } as never, draft: false }) as unknown as Promise<EventDoc>
const mkDate = (event: EventDoc, days: number, extra: Record<string, unknown> = {}) =>
  payload.create({ collection: 'event-dates', data: { event: event.id, starts: new Date(Date.now() + days * 86_400_000).toISOString(), ...extra } as never }) as unknown as Promise<EventDateDoc & { appearance?: boolean | null; dropOff?: boolean | null }>

describe('appearances.enabled', () => {
  it('counts only an exact true as on: a truthy text or number turns the fields off', async () => {
    const e = await mkEvent({ name: 'Expo', reusable: true })
    answer = true
    expect((await mkDate(e, 10)).appearance).toBe(true)
    for (const odd of ['false', 'yes', 1, {}, null, undefined]) {
      answer = odd
      expect((await mkDate(e, 20, { appearance: true })).appearance).toBe(false)
    }
  })

  it('keeps an update from switching the fields on while enabled says no', async () => {
    answer = false
    const e = await mkEvent({ name: 'Swap meet', reusable: true })
    const d = await mkDate(e, 10)
    const updated = (await payload.update({ collection: 'event-dates', id: d.id, data: { appearance: true, dropOff: true } as never })) as unknown as { appearance?: boolean; dropOff?: boolean }
    expect(updated.appearance).toBe(false)
    expect(updated.dropOff).toBe(false)
  })

  it('treats a throwing enabled as off', async () => {
    const t = await mkEvent({ name: 'Throws', reusable: true })
    answer = true
    const td = await mkDate(t, 10)
    expect(td.appearance).toBe(true)
    answer = false
    const off = await mkDate(t, 15)
    expect(off.appearance).toBe(false)
    answer = 'throw'
    const after = (await payload.update({ collection: 'event-dates', id: off.id, data: { appearance: true } as never })) as unknown as { appearance?: boolean }
    expect(after.appearance).toBe(false)
    expect((await mkDate(t, 20, { appearance: true })).appearance).toBe(false)
  })

  it('treats a non-true answer on an update as off', async () => {
    const e = await mkEvent({ name: 'Open day', reusable: true })
    answer = true
    const d = await mkDate(e, 10)
    expect(d.appearance).toBe(true)
    answer = 'broken'
    // An edit that leaves the box alone keeps what was stored, even while enabled says no or throws.
    const edited = (await payload.update({ collection: 'event-dates', id: d.id, data: { notes: 'bring snacks' } as never })) as unknown as { appearance?: boolean }
    expect(edited.appearance).toBe(true)
    answer = 'throw'
    const again = (await payload.update({ collection: 'event-dates', id: d.id, data: { notes: 'bring more' } as never })) as unknown as { appearance?: boolean }
    expect(again.appearance).toBe(true)
  })

  it('keeps a stored drop-off through an unrelated edit while off, and still refuses a new tick', async () => {
    const e = await mkEvent({ name: 'Drop day', reusable: true })
    answer = true
    const d = await mkDate(e, 11, { appearance: true, dropOff: true })
    expect(d.dropOff).toBe(true)
    const other = await mkDate(e, 12, { appearance: true })
    answer = 'throw'
    const edited = (await payload.update({ collection: 'event-dates', id: d.id, data: { notes: 'x' } as never })) as unknown as { appearance?: boolean; dropOff?: boolean }
    expect(edited.appearance).toBe(true)
    expect(edited.dropOff).toBe(true)
    const tried = (await payload.update({ collection: 'event-dates', id: other.id, data: { dropOff: true } as never })) as unknown as { dropOff?: boolean }
    expect(tried.dropOff).toBeFalsy()
  })

  it('refuses at start-up an enabled that is not a function', () => {
    const config = { collections: [] } as never
    for (const bad of [false, null, 0, '', 'yes', true]) {
      expect(() => events({ media: false, appearances: { enabled: bad as never } })(config)).toThrow('events: appearances.enabled must be a function')
    }
    expect(() => events({ media: false, appearances: { enabled: () => true } })(config)).not.toThrow()
    expect(() => events({ media: false, appearances: {} })(config)).not.toThrow()
  })
})
