import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, type Endpoint, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { arrangeDates, events, mergeEvents, type EventDateDoc, type EventDoc } from '../src/index.js'

/**
 * A published event with an unpublished draft stays as it is live until someone publishes the draft: a draft save
 * doesn't remove a recurring event's dates, and the plugin's own writes neither put the draft live nor unpublish.
 * Made-up events only.
 */
let payload: Payload
let mongo: MongoMemoryReplSet
let staff: Record<string, unknown>

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('events-drafts'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [events({ media: false, appearances: false, defaultTimezone: 'America/Phoenix', access: { write: ({ req }) => Boolean(req.user) } })],
    }),
  })
  const u = await payload.create({ collection: 'users', data: { email: 'staff@example.invalid', password: 'correct-horse-battery' } })
  staff = { ...u, collection: 'users' }
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10)
const weekly = { every: 1, unit: 'week', weekdays: ['TU'], time: '18:00', durationMinutes: 60, ends: 'never', timezone: 'America/Phoenix' }
const asStaff = async () => {
  const req = (await createLocalReq({ user: staff as never }, payload)) as PayloadRequest
  req.user = staff as never
  return req
}
const publish = (data: Record<string, unknown>) => payload.create({ collection: 'events', data: { _status: 'published', ...data } as never, draft: false }) as unknown as Promise<EventDoc>
const saveDraft = (id: unknown, data: Record<string, unknown>) => payload.update({ collection: 'events', id: id as string, data: data as never, draft: true })
const live = async (id: unknown) => (await payload.findByID({ collection: 'events', id: id as string, depth: 0 })) as unknown as EventDoc & { _status: string }
const latest = async (id: unknown) => (await payload.findByID({ collection: 'events', id: id as string, depth: 0, draft: true })) as unknown as EventDoc & { _status: string }
const dateIds = async (event: unknown) =>
  ((await payload.find({ collection: 'event-dates', where: { event: { equals: event } }, sort: 'starts', limit: 0, pagination: false, depth: 0 })).docs as unknown as EventDateDoc[]).map((d) => String(d.id))
const endpoint = (path: string) => (payload.collections.events!.config.endpoints as Endpoint[]).find((e) => e.path === path)!

describe('a draft saved over a published recurring event', () => {
  it('keeps the live dates, with the same ids, until the draft is published', async () => {
    const e = await publish({ name: 'Tuesday turtle walk', recurring: true, rule: { ...weekly, from: day(0) } })
    const before = await dateIds(e.id)
    expect(before.length).toBeGreaterThan(0)
    await saveDraft(e.id, { summary: 'Bring water.' })
    expect(await dateIds(e.id)).toEqual(before)
    // A rule change in a draft waits for publishing too.
    await saveDraft(e.id, { rule: { ...weekly, weekdays: ['WE'], from: day(0) } })
    expect(await dateIds(e.id)).toEqual(before)
    await payload.update({ collection: 'events', id: e.id, data: { _status: 'published' } as never, draft: false })
    const after = await dateIds(e.id)
    expect(after.length).toBeGreaterThan(0)
    expect(after.some((id) => before.includes(id))).toBe(false)
  })

  it('clears the future dates when a draft that ends the rule is published', async () => {
    const e = await publish({ name: 'Friday frog chorus', recurring: true, rule: { ...weekly, weekdays: ['FR'], from: day(0) } })
    expect((await dateIds(e.id)).length).toBeGreaterThan(0)
    await saveDraft(e.id, { recurring: false })
    expect((await dateIds(e.id)).length).toBeGreaterThan(0)
    await payload.update({ collection: 'events', id: e.id, data: { _status: 'published' } as never, draft: false })
    expect(await dateIds(e.id)).toEqual([])
  })

  it('still clears the future dates on unpublish', async () => {
    const e = await publish({ name: 'Thursday lizard count', recurring: true, rule: { ...weekly, weekdays: ['TH'], from: day(0) } })
    expect((await dateIds(e.id)).length).toBeGreaterThan(0)
    await payload.update({ collection: 'events', id: e.id, data: { _status: 'draft' } as never, draft: false })
    expect(await dateIds(e.id)).toEqual([])
  })
})

describe('the plugin’s own writes on an event with an unpublished draft', () => {
  it('“not a duplicate” keeps the other event live as published, and its draft as a draft', async () => {
    const a = await publish({ name: 'Gecko swap meet' })
    const b = await publish({ name: 'Gecko show old name' })
    await saveDraft(b.id, { name: 'Gecko show new name' })
    const req = await asStaff()
    req.data = { of: b.id } as never
    req.routeParams = { id: String(a.id) }
    await endpoint('/:id/not-duplicate').handler(req)
    const shown = await live(b.id)
    expect(shown).toMatchObject({ name: 'Gecko show old name', _status: 'published' })
    expect((shown.notDuplicateOf ?? []).map(String)).toEqual([String(a.id)])
    const pending = await latest(b.id)
    expect(pending).toMatchObject({ name: 'Gecko show new name', _status: 'draft' })
    expect((pending.notDuplicateOf ?? []).map(String)).toEqual([String(a.id)])
  })

  it('adds the mark to each copy’s own list, so the live event never takes the draft’s list', async () => {
    const a = await publish({ name: 'Skink social' })
    const b = await publish({ name: 'Skink fair' })
    const c = await publish({ name: 'Skink swap' })
    await saveDraft(b.id, { notDuplicateOf: [c.id] })
    const req = await asStaff()
    req.data = { of: b.id } as never
    req.routeParams = { id: String(a.id) }
    await endpoint('/:id/not-duplicate').handler(req)
    expect(((await live(b.id)).notDuplicateOf ?? []).map(String)).toEqual([String(a.id)])
    expect(((await latest(b.id)).notDuplicateOf ?? []).map(String).sort()).toEqual([String(c.id), String(a.id)].sort())
    expect((await live(b.id))._status).toBe('published')
  })

  it('the mirrored mark from saving another event keeps the named event live as published', async () => {
    const b = await publish({ name: 'Snake expo old name' })
    await saveDraft(b.id, { name: 'Snake expo new name' })
    await publish({ name: 'Snake expo spring', notDuplicateOf: [b.id] })
    expect(await live(b.id)).toMatchObject({ name: 'Snake expo old name', _status: 'published' })
    expect(await latest(b.id)).toMatchObject({ name: 'Snake expo new name', _status: 'draft' })
  })

  it('a merge keeps the target live as published and carries its new fields onto the draft too', async () => {
    const into = await publish({ name: 'Frog fair old name' })
    const from = await publish({ name: 'Frog fair east' })
    await saveDraft(into.id, { name: 'Frog fair new name' })
    await mergeEvents(await asStaff(), { into: String(into.id), from: [String(from.id)], apply: true })
    const shown = await live(into.id)
    expect(shown).toMatchObject({ name: 'Frog fair old name', _status: 'published', reusable: true })
    expect(shown.formerSlugs).toContain(from.slug)
    const pending = await latest(into.id)
    expect(pending).toMatchObject({ name: 'Frog fair new name', _status: 'draft', reusable: true })
    expect(pending.formerSlugs).toContain(from.slug)
  })

  it('a split that ends the rule keeps the event live as published', async () => {
    const e = await publish({ name: 'Monday newt club old name', recurring: true, rule: { ...weekly, weekdays: ['MO'], from: day(0) } })
    await saveDraft(e.id, { name: 'Monday newt club new name' })
    await arrangeDates(await asStaff(), { event: String(e.id), allIndividual: true, apply: true })
    expect(await live(e.id)).toMatchObject({ name: 'Monday newt club old name', _status: 'published', recurring: false })
    expect(await latest(e.id)).toMatchObject({ name: 'Monday newt club new name', _status: 'draft', recurring: false })
  })

  it('an event with no pending draft is saved as before', async () => {
    const a = await publish({ name: 'Iguana meetup' })
    const b = await publish({ name: 'Iguana picnic' })
    const req = await asStaff()
    req.data = { of: b.id } as never
    req.routeParams = { id: String(a.id) }
    await endpoint('/:id/not-duplicate').handler(req)
    expect(await live(b.id)).toMatchObject({ name: 'Iguana picnic', _status: 'published' })
    expect((await latest(b.id))._status).toBe('published')
  })
})
