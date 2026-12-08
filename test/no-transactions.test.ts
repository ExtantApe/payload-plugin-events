import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Access, type CollectionConfig, type Config, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { events, type EventDoc } from '../src/index.js'

/**
 * A database with no transactions (a single MongoDB server, not a replica set). The after-save scope check can't undo
 * a save there, so a write rule's query refuses the save before anything is written (2026-12-08). `true` and server
 * code still save. Made-up events and users, its own in-memory server, stopped at the end.
 */
type Who = { id: string; collection: 'users'; role: string; sites?: string[] }
const rule: Access = ({ req }) => {
  const u = req.user as unknown as Who | null
  if (u?.role === 'platform') return true
  if (u?.role === 'curator') return { site: { in: u.sites ?? [] } }
  return false
}
let payload: Payload
let mongo: MongoMemoryServer

const addSite = (): ((c: Config) => Config) => (c) => ({
  ...c,
  collections: c.collections!.map((col: CollectionConfig) => (['events', 'event-dates'].includes(col.slug) ? { ...col, fields: [...col.fields, { name: 'site', type: 'text' }] } : col)),
})

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  payload = await getPayload({
    key: 'events-no-transactions',
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('events-no-tx'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'sites', type: 'text', hasMany: true }] }],
      plugins: [events({ media: false, copyToDates: ['site'], defaultTimezone: 'America/Phoenix', access: { write: (args) => rule(args) } }), addSite()],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const user = (role: string, sites?: string[]) => ({ id: `0123456789abcdef0123456${role.length}`, collection: 'users', role, sites }) as never
const named = async (name: string) => (await payload.count({ collection: 'events', where: { name: { equals: name } } })).totalDocs

describe('a database without transactions (2026-12-08)', () => {
  it('refuses a curator’s scoped saves before writing, and lets true and server code save', async () => {
    const curator = { overrideAccess: false, user: user('curator', ['a']) }
    const own = (await payload.create({ collection: 'events', data: { name: 'Standalone own', site: 'a', reusable: true, _status: 'published' } as never, draft: false })) as unknown as EventDoc
    await expect(payload.create({ collection: 'events', data: { name: 'Standalone new', site: 'a' } as never, ...curator })).rejects.toMatchObject({ status: 403 })
    await expect(payload.update({ collection: 'events', id: own.id, data: { summary: 'Curator' } as never, ...curator })).rejects.toMatchObject({ status: 403 })
    await expect(payload.create({ collection: 'event-dates', data: { event: own.id, starts: '2031-05-01T17:00:00Z' } as never, ...curator })).rejects.toMatchObject({ status: 403 })
    expect(await named('Standalone new')).toBe(0)
    expect(((await payload.findByID({ collection: 'events', id: own.id, depth: 0 })) as unknown as EventDoc).summary ?? null).toBeNull()
    expect((await payload.count({ collection: 'event-dates', where: { event: { equals: own.id } } })).totalDocs).toBe(0)
    await payload.update({ collection: 'events', id: own.id, data: { summary: 'Platform' } as never, overrideAccess: false, user: user('platform') })
    await payload.create({ collection: 'event-dates', data: { event: own.id, starts: '2031-05-01T17:00:00Z' } as never })
    expect(((await payload.findByID({ collection: 'events', id: own.id, depth: 0 })) as unknown as EventDoc).summary).toBe('Platform')
  })
})
