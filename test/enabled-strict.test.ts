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
    answer = 'throw'
    const after = (await payload.update({ collection: 'event-dates', id: td.id, data: { appearance: true } as never })) as unknown as { appearance?: boolean }
    expect(after.appearance).toBe(false)
    expect((await mkDate(t, 20, { appearance: true })).appearance).toBe(false)
  })

  it('treats a non-true answer on an update as off', async () => {
    const e = await mkEvent({ name: 'Open day', reusable: true })
    answer = true
    const d = await mkDate(e, 10)
    expect(d.appearance).toBe(true)
    answer = 'broken'
    const updated = (await payload.update({ collection: 'event-dates', id: d.id, data: { appearance: true } as never })) as unknown as { appearance?: boolean }
    expect(updated.appearance).toBe(false)
  })
})
