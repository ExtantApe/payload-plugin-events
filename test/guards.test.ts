import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Access, type CollectionConfig, type Config, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { isWriteConflict } from '../src/access.js'
import { eventBySlug, events, mergeEvents, type EventDateDoc, type EventDoc } from '../src/index.js'
import { UNCLEAR_PROTECTION } from '../src/sync.js'

/**
 * A made-up two-site install, driven through both the Local API and REST (Payload's own request handler, with a
 * signed-in token). `access.write` answers `true` for a platform admin and a query for a curator of some sites. The
 * site's `protectDate` answer can be swapped per test. Its own in-memory database, stopped at the end.
 */
type Who = { id: string; collection: 'users'; email: string; role: string; sites?: string[] }
const siteRule: Access = ({ req }) => {
  const u = req.user as unknown as Who | null
  if (u?.role === 'platform') return true
  if (u?.role === 'curator') return { site: { in: u.sites ?? [] } }
  return false
}
const PASSWORD = 'correct-horse-battery'
let rule: Access = siteRule
const withRule = async (r: Access, body: () => Promise<void>) => {
  rule = r
  try {
    await body()
  } finally {
    rule = siteRule
  }
}
let protectAnswer: () => unknown = () => null
let payload: Payload
let mongo: MongoMemoryReplSet
let platform: Who
let curatorA: Who
let curatorAB: Who
const tokens = new Map<string, string>()

const addSite = (): ((c: Config) => Config) => (c) => ({
  ...c,
  collections: c.collections!.map((col: CollectionConfig) => (['events', 'event-dates'].includes(col.slug) ? { ...col, fields: [...col.fields, { name: 'site', type: 'text', index: true }] } : col)),
})

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('events-guards'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'sites', type: 'text', hasMany: true }] }],
      plugins: [
        events({
          media: false,
          copyToDates: ['site'],
          defaultTimezone: 'America/Phoenix',
          access: { write: (args) => rule(args) },
          protectDate: () => protectAnswer() as never,
        }),
        addSite(),
      ],
    }),
  })
  const mkUser = async (email: string, data: Record<string, unknown>) => {
    const u = (await payload.create({ collection: 'users', data: { email, password: PASSWORD, ...data } as never })) as unknown as Who
    const { token } = await payload.login({ collection: 'users', data: { email, password: PASSWORD } })
    tokens.set(String(u.id), token!)
    return { ...u, collection: 'users' } as Who
  }
  platform = await mkUser('platform@example.invalid', { role: 'platform' })
  curatorA = await mkUser('curator-a@example.invalid', { role: 'curator', sites: ['a'] })
  curatorAB = await mkUser('curator-ab@example.invalid', { role: 'curator', sites: ['a', 'b'] })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const rest = async (who: Who, method: string, path: string, body?: unknown) => {
  const res = await handleEndpoints({
    config: payload.config as never,
    request: new Request(`http://localhost/api${path}`, {
      method,
      headers: { Authorization: `JWT ${tokens.get(String(who.id))}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  })
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null } // eslint-disable-line @typescript-eslint/no-explicit-any
}
const as = (who: Who) => ({ overrideAccess: false, user: who as never })
const mk = (name: string, site: string, data: Record<string, unknown> = {}) =>
  payload.create({ collection: 'events', data: { name, site, _status: 'published', ...data } as never, draft: false }) as unknown as Promise<EventDoc>
const get = async (id: unknown) => (await payload.findByID({ collection: 'events', id: id as string, depth: 0, draft: true })) as unknown as EventDoc
const notDup = async (id: unknown) => ((await get(id)).notDuplicateOf ?? []).map(String).sort()
const named = async (name: string) => (await payload.count({ collection: 'events', where: { name: { equals: name } } })).totalDocs
const mkDate = (event: EventDoc, data: Record<string, unknown> = {}) =>
  payload.create({ collection: 'event-dates', data: { event: event.id, starts: new Date(Date.now() + 30 * 86_400_000).toISOString(), ...data } as never }) as unknown as Promise<EventDateDoc>
const dateExists = async (id: unknown) => (await payload.count({ collection: 'event-dates', where: { id: { equals: id } } })).totalDocs === 1
const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10)
const weekly = { every: 1, unit: 'week', weekdays: ['TH'], time: '19:00', durationMinutes: 120, ends: 'never', timezone: 'America/Phoenix', from: day(0) }

describe('"not a duplicate" names only events the caller may change (2026-12-08)', () => {
  it('Local API: a curator of site A naming a site B event is refused, on create and edit, and neither event changes', async () => {
    const a = await mk('Scope A one', 'a')
    const a2 = await mk('Scope A two', 'a')
    const b = await mk('Scope B one', 'b')
    await expect(payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    // A list that mixes an allowed event with a refused one is refused whole.
    await expect(payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [a2.id, b.id] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    await expect(payload.create({ collection: 'events', data: { name: 'Scope A new', site: 'a', notDuplicateOf: [b.id] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect(await notDup(a.id)).toEqual([])
    expect(await notDup(a2.id)).toEqual([])
    expect(await notDup(b.id)).toEqual([])
    expect(await named('Scope A new')).toBe(0)
  })

  it('REST: the same refusals answer 404 and write nothing', async () => {
    const a = await mk('Rest scope A', 'a')
    const b = await mk('Rest scope B', 'b')
    expect((await rest(curatorA, 'PATCH', `/events/${a.id}`, { notDuplicateOf: [b.id] })).status).toBe(404)
    expect((await rest(curatorA, 'POST', '/events', { name: 'Rest scope new', site: 'a', notDuplicateOf: [b.id] })).status).toBe(404)
    expect(await notDup(a.id)).toEqual([])
    expect(await notDup(b.id)).toEqual([])
    expect(await named('Rest scope new')).toBe(0)
  })

  it('bulk updates, Local API and REST: every document is refused, and nothing is written on either site', async () => {
    const a1 = await mk('Bulk scope A one', 'a')
    const a2 = await mk('Bulk scope A two', 'a')
    const b = await mk('Bulk scope B', 'b')
    const where = { id: { in: [a1.id, a2.id] } }
    const res = await payload.update({ collection: 'events', where, data: { notDuplicateOf: [b.id] } as never, ...as(curatorA) })
    expect(res.docs).toHaveLength(0)
    expect(res.errors).toHaveLength(2)
    const viaRest = await rest(curatorA, 'PATCH', `/events?where[id][in][0]=${a1.id}&where[id][in][1]=${a2.id}`, { notDuplicateOf: [b.id] })
    expect(viaRest.status).toBeGreaterThanOrEqual(400)
    expect(viaRest.status).toBeLessThan(500)
    expect(viaRest.body?.docs ?? []).toHaveLength(0)
    for (const id of [a1.id, a2.id, b.id]) expect(await notDup(id)).toEqual([])
  })

  it('a curator of both sites links events across them, both ways, through the Local API and REST', async () => {
    const a = await mk('Both sites A', 'a')
    const b = await mk('Both sites B', 'b')
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, ...as(curatorAB) })
    expect(await notDup(a.id)).toEqual([String(b.id)])
    expect(await notDup(b.id)).toEqual([String(a.id)])
    const a2 = await mk('Both sites A two', 'a')
    const b2 = await mk('Both sites B two', 'b')
    expect((await rest(curatorAB, 'PATCH', `/events/${b2.id}`, { notDuplicateOf: [a2.id] })).status).toBe(200)
    expect(await notDup(a2.id)).toEqual([String(b2.id)])
  })

  it('a curator of site A still links two site A events, by save, REST and the endpoint', async () => {
    const [a1, a2, a3, a4] = await Promise.all(['one', 'two', 'three', 'four'].map((n) => mk(`Same site ${n}`, 'a')))
    await payload.update({ collection: 'events', id: a1!.id, data: { notDuplicateOf: [a2!.id] } as never, ...as(curatorA) })
    expect(await notDup(a2!.id)).toEqual([String(a1!.id)])
    expect((await rest(curatorA, 'PATCH', `/events/${a3!.id}`, { notDuplicateOf: [a4!.id] })).status).toBe(200)
    expect(await notDup(a4!.id)).toEqual([String(a3!.id)])
    expect((await rest(curatorA, 'POST', `/events/${a1!.id}/not-duplicate`, { of: a4!.id })).status).toBe(200)
    expect(await notDup(a4!.id)).toEqual([String(a1!.id), String(a3!.id)].sort())
  })

  it('server code that skips access (the Local API default) still links any two events', async () => {
    const a = await mk('Server code A', 'a')
    const b = await mk('Server code B', 'b')
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never })
    expect(await notDup(b.id)).toEqual([String(a.id)])
  })
})

describe('"not a duplicate" asks the rule about each event it names (2026-12-08, second review)', () => {
  // A rule that answers per event when given an id (true only for the curator's own sites), and a site query without.
  const perEvent: Access = async ({ req, id }) => {
    const u = req.user as unknown as Who | null
    if (u?.role !== 'curator') return siteRule({ req } as never)
    if (id === undefined) return { site: { in: u.sites ?? [] } }
    const e = (await req.payload.findByID({ collection: 'events', id: id as string, depth: 0, overrideAccess: true, disableErrors: true, req })) as EventDoc | null
    return Boolean(e && (u.sites ?? []).includes(String(e.site)))
  }

  it('a rule that answers per event: a site A curator still can’t name a site B event, by REST or the Local API', async () => {
    const a = await mk('Per-event A', 'a')
    const a2 = await mk('Per-event A two', 'a')
    const b = await mk('Per-event B', 'b')
    await withRule(perEvent, async () => {
      expect((await rest(curatorA, 'PATCH', `/events/${a.id}`, { notDuplicateOf: [b.id] })).status).toBe(404)
      await expect(payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
      await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [a2.id] } as never, ...as(curatorA) })
    })
    expect(await notDup(b.id)).toEqual([])
    expect(await notDup(a.id)).toEqual([String(a2.id)])
    expect(await notDup(a2.id)).toEqual([String(a.id)])
  })

  it('a rule that throws after its first answer refuses the save, and nothing is written', async () => {
    const a = await mk('Throwing rule A', 'a')
    const b = await mk('Throwing rule B', 'b')
    let calls = 0
    const flaky: Access = ({ req }) => {
      if (calls++ === 0) return siteRule({ req } as never)
      throw new Error('directory down')
    }
    await withRule(flaky, async () => {
      expect((await rest(curatorA, 'PATCH', `/events/${a.id}`, { notDuplicateOf: [b.id] })).status).toBe(404)
      calls = 0
      await expect(payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    })
    expect(await notDup(a.id)).toEqual([])
    expect(await notDup(b.id)).toEqual([])
  })

  it('skipping access with a user passed still checks that user; with no user, it links', async () => {
    const a = await mk('Override A', 'a')
    const a2 = await mk('Override A two', 'a')
    const b = await mk('Override B', 'b')
    await expect(payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, overrideAccess: true, user: curatorA as never })).rejects.toMatchObject({ status: 404 })
    expect(await notDup(b.id)).toEqual([])
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [a2.id] } as never, overrideAccess: true, user: curatorA as never })
    expect(await notDup(a2.id)).toEqual([String(a.id)])
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [a2.id, b.id] } as never, overrideAccess: true })
    expect(await notDup(b.id)).toEqual([String(a.id)])
  })

  it('a single id where a list belongs is a 400, and nothing is written', async () => {
    const a = await mk('Not a list A', 'a')
    const a2 = await mk('Not a list A two', 'a')
    expect((await rest(platform, 'PATCH', `/events/${a.id}`, { notDuplicateOf: String(a2.id) })).status).toBe(400)
    await expect(payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: String(a2.id) } as never, ...as(platform) })).rejects.toMatchObject({ status: 400 })
    expect(await notDup(a.id)).toEqual([])
    expect(await notDup(a2.id)).toEqual([])
  })

  it('a bulk update naming one event from two leaves that event listing both', async () => {
    const a1 = await mk('Bulk mirror one', 'a')
    const a2 = await mk('Bulk mirror two', 'a')
    const c = await mk('Bulk mirror target', 'a')
    const res = await payload.update({ collection: 'events', where: { id: { in: [a1.id, a2.id] } }, data: { notDuplicateOf: [c.id] } as never, ...as(platform) })
    expect(res.errors).toEqual([])
    expect(await notDup(c.id)).toEqual([String(a1.id), String(a2.id)].sort())
  })
})

describe('"not a duplicate" through duplicate and restore (2026-12-08, third review)', () => {
  const total = async () => (await payload.count({ collection: 'events' })).totalDocs
  // Lets someone not signed in write site A events, so a restore can run without a user and without skipping access.
  const anonSiteA: Access = (args) => (args.req.user ? siteRule(args) : { site: { in: ['a'] } })

  it('duplicating an event with a mark on another site is refused for a curator of one site, by REST and the Local API', async () => {
    const a = await mk('Duplicate source A', 'a')
    const b = await mk('Duplicate mark B', 'b')
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, ...as(platform) })
    expect(await notDup(b.id)).toEqual([String(a.id)])
    const count = await total()
    expect((await rest(curatorA, 'POST', `/events/${a.id}/duplicate`, {})).status).toBe(404)
    await expect(payload.duplicate({ collection: 'events', id: a.id, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect(await notDup(b.id)).toEqual([String(a.id)])
    expect(await total()).toBe(count)
  })

  it('duplicating an event whose marks are all on the curator’s own site still works, and marks both', async () => {
    const a = await mk('Duplicate same-site source', 'a')
    const a2 = await mk('Duplicate same-site mark', 'a')
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [a2.id] } as never, ...as(curatorA) })
    const copy = (await payload.duplicate({ collection: 'events', id: a.id, ...as(curatorA) })) as unknown as EventDoc
    expect(await notDup(a2.id)).toEqual([String(a.id), String(copy.id)].sort())
  })

  it('a restore can’t bring back a mark on another site through a context flag, or as server code with no user', async () => {
    const a = await mk('Restore A', 'a')
    const b = await mk('Restore B', 'b')
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, ...as(platform) })
    await payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [] } as never, ...as(platform) })
    const { docs } = await payload.findVersions({ collection: 'events', where: { parent: { equals: a.id } }, sort: '-updatedAt', limit: 0, pagination: false, depth: 0 })
    const marked = docs.find((v) => ((v.version as EventDoc).notDuplicateOf ?? []).map(String).includes(String(b.id)))!
    expect(marked).toBeTruthy()
    await withRule(anonSiteA, async () => {
      await expect(payload.restoreVersion({ collection: 'events', id: String(marked.id), overrideAccess: false, context: { eventsAccessSkipped: true } })).rejects.toMatchObject({ status: 404 })
      // The same flag on an ordinary save gives nothing either.
      await expect(payload.update({ collection: 'events', id: a.id, data: { notDuplicateOf: [b.id] } as never, overrideAccess: false, context: { eventsAccessSkipped: true } })).rejects.toMatchObject({ status: 404 })
    })
    // Server code restoring with no user is checked too (a restore can't tell Events it skipped access).
    await expect(payload.restoreVersion({ collection: 'events', id: String(marked.id) })).rejects.toMatchObject({ status: 404 })
    expect(await notDup(a.id)).toEqual([])
  })
})

describe('fields only Events sets are kept from anyone else (2026-12-08)', () => {
  it('a new date sent with plugin-only values is saved as a hand-made date, by REST and by the Local API', async () => {
    const e = await mk('Locked date fields', 'a', { reusable: true })
    const sneaky = { source: 'rule', edited: true, slot: '2031-01-01T00:00:00.000Z', generatedBy: 'made-up' }
    const viaRest = await rest(platform, 'POST', '/event-dates', { event: e.id, starts: '2031-01-01T17:00:00Z', ...sneaky })
    expect(viaRest.status).toBe(201)
    const local = await payload.create({ collection: 'event-dates', data: { event: e.id, starts: '2031-02-01T17:00:00Z', ...sneaky } as never })
    for (const id of [viaRest.body!.doc.id, local.id]) {
      const d = (await payload.findByID({ collection: 'event-dates', id, depth: 0 })) as unknown as Record<string, unknown>
      expect(d.source).toBe('manual')
      expect(d.edited ?? false).toBe(false)
      expect(d.slot ?? null).toBeNull()
      expect(d.generatedBy ?? null).toBeNull()
    }
  })

  it('an edit of a rule-made date keeps its source, slot and rule, and is marked edited, by REST and by the Local API', async () => {
    const e = await mk('Locked rule dates', 'a', { recurring: true, rule: weekly })
    const { docs } = await payload.find({ collection: 'event-dates', where: { event: { equals: e.id } }, sort: 'starts', limit: 2, depth: 0 })
    const [first, second] = docs as unknown as Record<string, unknown>[]
    const sneaky = { source: 'manual', edited: false, slot: 'elsewhere', generatedBy: 'made-up', notes: 'changed' }
    expect((await rest(platform, 'PATCH', `/event-dates/${first!.id}`, sneaky)).status).toBe(200)
    await payload.update({ collection: 'event-dates', id: second!.id as string, data: sneaky as never })
    for (const before of [first!, second!]) {
      const after = (await payload.findByID({ collection: 'event-dates', id: before.id as string, depth: 0 })) as unknown as Record<string, unknown>
      expect(after).toMatchObject({ source: 'rule', slot: before.slot, generatedBy: before.generatedBy, edited: true, notes: 'changed' })
    }
  })

  it('an event’s old addresses and rule summary can’t be written by REST or the Local API', async () => {
    const owner = await mk('Address owner', 'a')
    const sneaky = { formerSlugs: [owner.slug], ruleSummary: 'Made up', ruleFingerprint: 'made-up' }
    const viaRest = await rest(platform, 'POST', '/events', { name: 'Address taker', site: 'a', _status: 'published', ...sneaky })
    expect(viaRest.status).toBe(201)
    const local = (await payload.create({ collection: 'events', data: { name: 'Address taker two', site: 'a', _status: 'published', ...sneaky } as never, draft: false })) as unknown as EventDoc
    for (const id of [viaRest.body!.doc.id, local.id]) {
      const e = await get(id)
      expect(e.formerSlugs ?? []).toEqual([])
      expect(e.ruleSummary ?? null).toBeNull()
      expect(e.ruleFingerprint ?? null).toBeNull()
      expect((await rest(platform, 'PATCH', `/events/${id}`, sneaky)).status).toBe(200)
      await payload.update({ collection: 'events', id, data: sneaky as never })
      expect((await get(id)).formerSlugs ?? []).toEqual([])
    }
    // The owner's address still leads to the owner.
    expect((await eventBySlug(payload, owner.slug)).event?.id).toBe(owner.id)
  })
})

describe('protectDate: only null lets a date go (2026-12-08)', () => {
  const odd: [string, unknown][] = [
    ['false', false],
    ['0', 0],
    ["''", ''],
    ['undefined', undefined],
    ["'true'", 'true'],
    ['{}', {}],
  ]
  const answering = async (answer: unknown, body: () => Promise<void>) => {
    protectAnswer = () => answer
    try {
      await body()
    } finally {
      protectAnswer = () => null
    }
  }

  it('refuses to delete a date, or the event holding it, on any answer but null', async () => {
    const e = await mk('Protect delete', 'a', { reusable: true })
    const d = await mkDate(e)
    for (const [label, answer] of odd)
      await answering(answer, async () => {
        const message = answer === 'true' ? 'true' : UNCLEAR_PROTECTION
        await expect(payload.delete({ collection: 'event-dates', id: d.id, ...as(platform) }), label).rejects.toMatchObject({ status: 400, message: `This date can’t be deleted: ${message}` })
        expect((await rest(platform, 'DELETE', `/event-dates/${d.id}`)).status, label).toBe(400)
        await expect(payload.delete({ collection: 'events', id: e.id, ...as(platform) }), label).rejects.toMatchObject({ status: 400 })
        expect(await dateExists(d.id), label).toBe(true)
      })
    await answering(null, async () => {
      await payload.delete({ collection: 'event-dates', id: d.id, ...as(platform) })
    })
    expect(await dateExists(d.id)).toBe(false)
  })

  it('refuses to move a date in a merge, or to another event, on any answer but null', async () => {
    const into = await mk('Protect merge into', 'a', { reusable: true })
    const from = await mk('Protect merge from', 'a')
    const d = await mkDate(from)
    const req = { payload, user: platform, context: {} } as never
    for (const [label, answer] of odd)
      await answering(answer, async () => {
        const plan = await mergeEvents(req, { into: String(into.id), from: [String(from.id)] })
        expect(plan.refused, label).toHaveLength(1)
        await expect(payload.update({ collection: 'event-dates', id: d.id, data: { event: into.id } as never, ...as(platform) }), label).rejects.toMatchObject({ status: 400 })
      })
    await answering(null, async () => {
      expect((await mergeEvents(req, { into: String(into.id), from: [String(from.id)] })).refused).toEqual([])
    })
  })

  it('keeps a rule-made date when the rule changes, on any answer but null', async () => {
    for (const [label, answer] of odd) {
      const e = await mk(`Protect rule ${label}`, 'a', { recurring: true, rule: weekly })
      const before = (await payload.find({ collection: 'event-dates', where: { event: { equals: e.id } }, limit: 0, pagination: false, depth: 0 })).docs.map((d) => d.id)
      await answering(answer, async () => {
        await payload.update({ collection: 'events', id: e.id, data: { rule: { ...weekly, time: '18:00' } } as never })
      })
      for (const id of before) expect(await dateExists(id), label).toBe(true)
    }
  })
})

describe('saves at the same moment answer 409 or succeed, never 500 (2026-12-08)', () => {
  const ok = (statuses: number[]) => {
    for (const s of statuses) expect([200, 201, 409]).toContain(s)
    expect(statuses.some((s) => s < 300)).toBe(true)
  }

  const oneDateMessage = 'A one-time event has one date. Tick “Reusable” on the event to add more.'
  const dateCount = async (event: EventDoc) =>
    (await payload.count({ collection: 'event-dates', where: { event: { equals: event.id } } })).totalDocs
  const createDate = (event: EventDoc, dayOfMonth: number) =>
    rest(platform, 'POST', '/event-dates', { event: event.id, starts: `2031-01-${10 + dayOfMonth}T17:00:00Z` })
  const oneWinner = (answers: Awaited<ReturnType<typeof rest>>[]) => {
    const statuses = answers.map((r) => r.status)
    expect(statuses.filter((s) => s === 200 || s === 201), `Statuses: ${statuses.join(', ')}`).toHaveLength(1)
    for (const { status, body } of answers) {
      expect([200, 201, 400, 409]).toContain(status)
      if (status === 400) expect(body?.errors?.[0]?.message).toBe(oneDateMessage)
      if (status === 409) expect(body?.errors?.[0]?.message).toBe('Someone else saved this at the same moment. Reload to see where it stands, then try again.')
    }
  }

  // Before the fix, requests that counted concurrently could all return 201 and leave extra dates.
  // Repeat on fresh events so a run where the requests happen to serialize still exercises the race.
  it.each([2, 4])('keeps one date from %i simultaneous creates on a one-time event', async (attempts) => {
    for (let round = 0; round < 3; round++) {
      const e = await mk(`One-time race ${attempts} round ${round}`, 'a')
      const before = await get(e.id)
      const versions = () => payload.findVersions({ collection: 'events', where: { parent: { equals: e.id } }, limit: 1 })
      const { totalDocs } = await versions()
      oneWinner(await Promise.all(Array.from({ length: attempts }, (_, i) => createDate(e, i))))
      expect(await dateCount(e)).toBe(1)
      // The event's own join list gains the one date; every other field (updatedAt included) stays as it was.
      const { dates: _before, ...beforeRest } = before as unknown as Record<string, unknown>
      const { dates: _after, ...afterRest } = (await get(e.id)) as unknown as Record<string, unknown>
      expect(afterRest).toEqual(beforeRest)
      expect((await versions()).totalDocs).toBe(totalDocs)
    }
  })

  it('keeps one date when a move and a create target the same one-time event', async () => {
    const from = await mk('Date move source', 'a')
    for (let round = 0; round < 3; round++) {
      const e = await mk(`Date move target ${round}`, 'a')
      const d = await mkDate(from)
      const [move, create] = await Promise.all([
        rest(platform, 'PATCH', `/event-dates/${d.id}`, { event: e.id }),
        createDate(e, round),
      ])
      oneWinner([move, create])
      expect(await dateCount(e)).toBe(1)
      expect(await dateCount(from)).toBe(move.status === 200 ? 0 : 1)
      if (move.status !== 200) await payload.delete({ collection: 'event-dates', id: d.id })
    }
  })

  it.each([
    ['reusable', { reusable: true }],
    ['recurring', { recurring: true, rule: weekly }],
  ] as const)('accepts four simultaneous creates on a %s event', async (kind, data) => {
    const e = await mk(`Simultaneous dates for a ${kind} event`, 'a', data)
    const before = await dateCount(e)
    const statuses = (await Promise.all([0, 1, 2, 3].map((i) => createDate(e, i)))).map((r) => r.status)
    expect(statuses).toEqual([201, 201, 201, 201])
    expect(await dateCount(e)).toBe(before + 4)
  })

  it('refuses a second sequential create on a one-time event with the existing message', async () => {
    const e = await mk('Sequential dates', 'a')
    expect((await createDate(e, 0)).status).toBe(201)
    const second = await createDate(e, 1)
    expect(second.status).toBe(400)
    expect(second.body?.errors?.[0]?.message).toBe(oneDateMessage)
    expect(await dateCount(e)).toBe(1)
  })

  // One bulk save runs every date's hooks at once in one transaction, so the database can't see the claims conflict.
  it('keeps one date when a bulk move sends two dates to the same one-time event', async () => {
    const from = await mk('Bulk move source', 'a', { reusable: true })
    const target = await mk('Bulk move target', 'a')
    const d1 = await mkDate(from, { starts: '2031-02-01T17:00:00Z' })
    const d2 = await mkDate(from, { starts: '2031-02-02T17:00:00Z' })
    const moved = await payload.update({ collection: 'event-dates', where: { id: { in: [d1.id, d2.id] } }, data: { event: target.id }, overrideAccess: true })
    expect(moved.docs.length).toBe(1)
    expect(moved.errors.length).toBe(1)
    expect(await dateCount(target)).toBe(1)
  })

  it('four rule changes to one recurring event at once leave one consistent set of dates', async () => {
    const e = await mk('Same moment rule', 'a', { recurring: true, rule: weekly })
    const statuses = (await Promise.all(['10:00', '11:00', '12:00', '13:00'].map((time) => rest(platform, 'PATCH', `/events/${e.id}`, { rule: { ...weekly, time } })))).map((r) => r.status)
    ok(statuses)
    const now = (await get(e.id)) as EventDoc
    const future = (await payload.find({ collection: 'event-dates', where: { and: [{ event: { equals: e.id } }, { starts: { greater_than_equal: new Date().toISOString() } }] }, limit: 0, pagination: false, depth: 0 })).docs as unknown as Record<string, unknown>[]
    expect(future.length).toBeGreaterThan(0)
    for (const d of future) expect(d.generatedBy).toBe(now.ruleFingerprint)
    expect(new Set(future.map((d) => d.slot)).size).toBe(future.length)
  })

  it('two deletes of one event, two merges and three "not a duplicate" marks at once', async () => {
    const e = await mk('Same moment delete', 'a', { recurring: true, rule: weekly })
    const deletes = (await Promise.all([1, 2].map(() => rest(platform, 'DELETE', `/events/${e.id}`)))).map((r) => r.status)
    for (const s of deletes) expect([200, 404, 409]).toContain(s)
    expect(deletes).toContain(200)
    expect(await payload.count({ collection: 'event-dates', where: { event: { equals: e.id } } })).toMatchObject({ totalDocs: 0 })

    const into = await mk('Same moment merge into', 'a')
    const from = await mk('Same moment merge from', 'a')
    const merges = (await Promise.all([1, 2].map(() => rest(platform, 'POST', '/events/merge', { into: into.id, from: [from.id], apply: true })))).map((r) => r.status)
    for (const s of merges) expect([200, 404, 409]).toContain(s)
    expect(merges).toContain(200)

    const a = await mk('Same moment mark A', 'a')
    const b = await mk('Same moment mark B', 'a')
    ok((await Promise.all([1, 2, 3].map(() => rest(platform, 'POST', `/events/${a.id}/not-duplicate`, { of: b.id })))).map((r) => r.status))
    expect(await notDup(a.id)).toEqual([String(b.id)])
    expect(await notDup(b.id)).toEqual([String(a.id)])
  })

  it('knows a write conflict when it sees one, and answers it 409 on both collections', async () => {
    const conflict = Object.assign(new Error('Write conflict'), { code: 112, codeName: 'WriteConflict' })
    const labelled = Object.assign(new Error('aborted'), { errorLabels: ['TransientTransactionError'] })
    expect(isWriteConflict(conflict)).toBe(true)
    expect(isWriteConflict(labelled)).toBe(true)
    expect(isWriteConflict(new Error('wrapped', { cause: conflict }))).toBe(true)
    expect(isWriteConflict(new Error('Something else'))).toBe(false)
    expect(isWriteConflict(null)).toBe(false)
    for (const slug of ['events', 'event-dates'] as const) {
      const hooks = payload.collections[slug]!.config.hooks.afterError ?? []
      const answers = await Promise.all(hooks.map((h) => h({ error: conflict, collection: payload.collections[slug]!.config, context: {}, req: {} as never, result: {} as never })))
      expect(answers.find(Boolean)).toMatchObject({ status: 409 })
      const other = await Promise.all(hooks.map((h) => h({ error: new Error('x'), collection: payload.collections[slug]!.config, context: {}, req: {} as never, result: {} as never })))
      expect(other.filter(Boolean)).toEqual([])
    }
  })
})
