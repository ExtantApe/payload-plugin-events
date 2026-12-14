import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { events, type EventDateDoc, type EventDoc } from '../src/index.js'

/** A made-up install with `appearances: { startTicked: false }`: new dates start unticked unless an event says otherwise. */
let payload: Payload
let mongo: MongoMemoryReplSet

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      admin: { user: 'users' },
      db: mongooseAdapter({ url: mongo.getUri('events-start-ticked'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [events({ media: false, appearances: { startTicked: false } })],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const mkEvent = (data: Record<string, unknown>) => payload.create({ collection: 'events', data: { _status: 'published', ...data } as never, draft: false }) as unknown as Promise<EventDoc & { appearsByDefault?: boolean | null }>
const mkDate = (event: EventDoc, days: number) =>
  payload.create({ collection: 'event-dates', data: { event: event.id, starts: new Date(Date.now() + days * 86_400_000).toISOString() } as never }) as unknown as Promise<EventDateDoc & { appearance?: boolean | null }>

describe('appearances.startTicked', () => {
  it('starts new events with the box unticked, and their dates unticked', async () => {
    const e = await mkEvent({ name: 'Swap meet', reusable: true })
    expect(e.appearsByDefault).toBe(false)
    expect((await mkDate(e, 10)).appearance).toBe(false)
    expect((await mkDate(e, 20)).appearance).toBe(false)
  })

  it('lets one event switch it on, and an event with no saved choice follow the option', async () => {
    const on = await mkEvent({ name: 'Expo', reusable: true, appearsByDefault: true })
    expect((await mkDate(on, 10)).appearance).toBe(true)
    const old = await mkEvent({ name: 'Older event', reusable: true })
    // The date hook reads the latest version, so the saved choice is removed from the version row too.
    const versions = (payload.db as unknown as { versions: Record<string, { updateMany: (f: unknown, u: unknown) => Promise<unknown> }> }).versions.events
    await versions!.updateMany({ parent: old.id }, { $set: { 'version.appearsByDefault': null } })
    await payload.db.updateOne({ collection: 'events', where: { id: { equals: old.id } }, data: { appearsByDefault: null } } as never)
    expect((await mkDate(old, 10)).appearance).toBe(false)
  })

  it('refuses at start-up a startTicked that is not true or false', () => {
    const config = { collections: [] } as never
    expect(() => events({ media: false, appearances: { startTicked: 'false' as never } })(config)).toThrow('events: appearances.startTicked must be true or false')
    expect(() => events({ media: false, appearances: { startTicked: false } })(config)).not.toThrow()
    expect(() => events({ media: false, appearances: {} })(config)).not.toThrow()
  })

  it('leaves a one-time event’s date unticked, as before', async () => {
    const once = await mkEvent({ name: 'Adoption day' })
    expect((await mkDate(once, 10)).appearance ?? false).toBe(false)
  })
})
