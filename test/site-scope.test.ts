import { configToSchema } from '@payloadcms/graphql'
import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { createRequire } from 'node:module'
import { buildConfig, commitTransaction, createLocalReq, getPayload, handleEndpoints, initTransaction, type Access, type CollectionConfig, type Config, type Payload, type PayloadRequest, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { asWhere } from '../src/access.js'
import { events, topUpRecurring, type EventDateDoc, type EventDoc } from '../src/index.js'
import { wouldBeInside } from '../src/scope.js'

// The same copy of graphql that Payload's schema was built with.
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')

/**
 * The saved result of a write must be inside the caller's write scope (2026-12-08, K1138). A made-up two-site install:
 * `access.write` answers `true` for a platform admin and `{ site: { in: [...] } }` for a curator. Driven through the
 * Local API, Payload's own REST handler with signed-in tokens, and GraphQL. Its own in-memory database, stopped at the end.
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
let payload: Payload
let mongo: MongoMemoryReplSet
let platform: Who
let curatorA: Who
let curatorAB: Who
let curatorNone: Who
const tokens = new Map<string, string>()

/**
 * The site's own hooks, as a host might write them. Each is off (null) unless a test turns it on, and back off after.
 * `hostSite`: a field hook on the event's `site` that sets it (from a request header, say), running after the
 * collection's hooks. `hostEvent`: the same on a date's `event`. `hostNested`: a date `afterChange` hook that makes a
 * nested save of another event with the same request and the request's user, access checked.
 */
let hostSite: string | null = null
let hostEvent: string | null = null
let hostNested: { id: string; site: string } | null = null
/** An event `afterChange` hook that runs `run` with its own request when the event `target` is saved, and keeps the outcome. */
let hostOnEvent: { target: string; run: (req: PayloadRequest) => Promise<unknown> } | null = null
const hostOutcomes: { ok: boolean; status?: number }[] = []
/** An event `beforeChange` hook, after the plugin's, that runs `run` with the save's request and keeps any error to itself. */
let hostBefore: ((req: PayloadRequest) => Promise<unknown>) | null = null
/** The same, run from the event's `site` field hook, which comes after the plugin's last check. */
let hostFieldBefore: ((req: PayloadRequest) => Promise<unknown>) | null = null
const hosting = async (set: () => void, body: () => Promise<void>) => {
  set()
  try {
    await body()
  } finally {
    hostSite = hostEvent = null
    hostNested = null
    hostOnEvent = null
    hostBefore = null
    hostFieldBefore = null
  }
}

const addSite = (): ((c: Config) => Config) => (c) => ({
  ...c,
  collections: c.collections!.map((col: CollectionConfig) => {
    if (col.slug === 'events')
      return {
        ...col,
        fields: [
          ...col.fields,
          {
            name: 'site',
            type: 'text',
            index: true,
            hooks: {
              beforeChange: [
                async ({ value, req }) => {
                  const run = hostFieldBefore
                  if (run) {
                    hostFieldBefore = null
                    await run(req).catch(() => undefined)
                  }
                  return hostSite ?? value
                },
              ],
            },
          },
          { name: 'regions', type: 'text', hasMany: true },
          { name: 'place', type: 'relationship', relationTo: ['users'] },
        ],
        hooks: {
          ...col.hooks,
          beforeChange: [
            ...(col.hooks?.beforeChange ?? []),
            async ({ data, req }) => {
              const run = hostBefore
              if (run) {
                hostBefore = null
                await run(req).catch(() => undefined)
              }
              return data
            },
          ],
          afterChange: [
            ...(col.hooks?.afterChange ?? []),
            async ({ doc, req }) => {
              const h = hostOnEvent
              if (!h || String(doc.id) !== h.target) return
              hostOnEvent = null
              try {
                await h.run(req)
                hostOutcomes.push({ ok: true })
              } catch (e) {
                hostOutcomes.push({ ok: false, status: (e as { status?: number }).status })
              }
            },
          ],
        },
      } as CollectionConfig
    if (col.slug === 'event-dates')
      return {
        ...col,
        fields: [
          ...col.fields.map((f) => ('name' in f && f.name === 'event' ? { ...f, hooks: { beforeChange: [({ value }: { value: unknown }) => hostEvent ?? value] } } : f)),
          { name: 'site', type: 'text', index: true },
        ],
        hooks: {
          ...col.hooks,
          afterChange: [
            ...(col.hooks?.afterChange ?? []),
            async ({ req }) => {
              const n = hostNested
              if (!n) return
              hostNested = null
              await req.payload.update({ collection: 'events', id: n.id, data: { site: n.site } as never, overrideAccess: false, user: req.user, req })
            },
          ],
        },
      } as CollectionConfig
    return col
  }),
})

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('events-site-scope'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'sites', type: 'text', hasMany: true }] }],
      plugins: [
        events({
          media: false,
          copyToDates: ['site'],
          defaultTimezone: 'America/Phoenix',
          access: { write: (args) => rule(args) },
          protectDate: ({ date }) => (String(date.notes ?? '').includes('booked') ? 'Booked.' : null),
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
  curatorNone = await mkUser('curator-none@example.invalid', { role: 'curator', sites: [] })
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
const gql = async (who: Who, source: string) => {
  const { schema } = configToSchema(payload.config)
  const req = (await createLocalReq({ user: who as never }, payload)) as PayloadRequest
  req.user = who as never
  req.payloadAPI = 'GraphQL'
  return (await graphql({ schema, source, contextValue: { req } })) as { data?: Record<string, unknown> | null; errors?: unknown[] }
}
const as = (who: Who) => ({ overrideAccess: false, user: who as never })
const mk = (name: string, site: string, data: Record<string, unknown> = {}) =>
  payload.create({ collection: 'events', data: { name, site, _status: 'published', ...data } as never, draft: false }) as unknown as Promise<EventDoc>
const get = async (id: unknown) => (await payload.findByID({ collection: 'events', id: id as string, depth: 0, draft: true })) as unknown as EventDoc
const date = async (id: unknown) => (await payload.findByID({ collection: 'event-dates', id: id as string, depth: 0 })) as unknown as EventDateDoc
const named = async (name: string) => (await payload.count({ collection: 'events', where: { name: { equals: name } } })).totalDocs
const datesOf = async (id: unknown) => (await payload.count({ collection: 'event-dates', where: { event: { equals: id } } })).totalDocs
const mkDate = (event: EventDoc, n = 1) =>
  payload.create({ collection: 'event-dates', data: { event: event.id, starts: `2031-0${n}-01T17:00:00Z` } as never }) as unknown as Promise<EventDateDoc>
const starts = '2031-05-01T17:00:00Z'

describe('a new or changed event must stay inside the caller’s write scope (2026-12-08)', () => {
  it('Local API: a site A curator can’t create an event on site B, or with no site, and nothing is saved', async () => {
    await expect(payload.create({ collection: 'events', data: { name: 'Scope local B', site: 'b' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    await expect(payload.create({ collection: 'events', data: { name: 'Scope local none' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    await expect(payload.create({ collection: 'events', data: { name: 'Scope local draft B', site: 'b' } as never, draft: true, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    for (const n of ['Scope local B', 'Scope local none', 'Scope local draft B']) expect(await named(n)).toBe(0)
  })

  it('Local API: a site A curator can’t move their own event to site B, published or as a draft', async () => {
    const a = await mk('Scope move own', 'a')
    await expect(payload.update({ collection: 'events', id: a.id, data: { site: 'b' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    await expect(payload.update({ collection: 'events', id: a.id, data: { site: 'b' } as never, draft: true, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    await expect(payload.update({ collection: 'events', id: a.id, data: { site: null } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect((await get(a.id)).site).toBe('a')
    const { totalDocs } = await payload.countVersions({ collection: 'events', where: { and: [{ parent: { equals: a.id } }, { 'version.site': { equals: 'b' } }] } })
    expect(totalDocs).toBe(0)
  })

  it('REST: create, edit, drafts, autosave and bulk edits onto site B answer 4xx and write nothing', async () => {
    const a = await mk('Scope rest own', 'a')
    const a2 = await mk('Scope rest own two', 'a')
    expect((await rest(curatorA, 'POST', '/events', { name: 'Scope rest B', site: 'b' })).status).toBe(404)
    expect((await rest(curatorA, 'POST', '/events?draft=true', { name: 'Scope rest draft B', site: 'b' })).status).toBe(404)
    expect((await rest(curatorA, 'PATCH', `/events/${a.id}`, { site: 'b' })).status).toBe(404)
    expect((await rest(curatorA, 'PATCH', `/events/${a.id}?draft=true`, { site: 'b' })).status).toBe(404)
    expect((await rest(curatorA, 'PATCH', `/events/${a.id}?draft=true&autosave=true`, { site: 'b' })).status).toBe(404)
    const bulk = await rest(curatorA, 'PATCH', `/events?where[id][in][0]=${a.id}&where[id][in][1]=${a2.id}`, { site: 'b' })
    expect(bulk.status).toBeGreaterThanOrEqual(400)
    expect(bulk.status).toBeLessThan(500)
    expect(bulk.body?.docs ?? []).toHaveLength(0)
    expect((await get(a.id)).site).toBe('a')
    expect((await get(a2.id)).site).toBe('a')
    expect(await named('Scope rest B')).toBe(0)
    expect(await named('Scope rest draft B')).toBe(0)
  })

  it('Local API bulk edit: every event is refused, none moves', async () => {
    const a1 = await mk('Scope bulk one', 'a')
    const a2 = await mk('Scope bulk two', 'a')
    const res = await payload.update({ collection: 'events', where: { id: { in: [a1.id, a2.id] } }, data: { site: 'b' } as never, ...as(curatorA) })
    expect(res.docs).toHaveLength(0)
    expect(res.errors).toHaveLength(2)
    for (const id of [a1.id, a2.id]) expect((await get(id)).site).toBe('a')
  })

  it('GraphQL: creating on site B or moving an event there is refused, and nothing is written', async () => {
    const a = await mk('Scope gql own', 'a')
    const created = await gql(curatorA, 'mutation { createEvent(data: { name: "Scope gql B", type: other, site: "b" }) { id } }')
    expect(created.errors?.length).toBeGreaterThan(0)
    const moved = await gql(curatorA, `mutation { updateEvent(id: "${a.id}", data: { site: "b" }) { id } }`)
    expect(moved.errors?.length).toBeGreaterThan(0)
    expect(await named('Scope gql B')).toBe(0)
    expect((await get(a.id)).site).toBe('a')
    // The same curator's own-site edit goes through GraphQL.
    expect((await gql(curatorA, `mutation { updateEvent(id: "${a.id}", data: { summary: "Fine" }) { id } }`)).errors).toBeUndefined()
  })

  it('a duplicate onto site B is refused, by REST and the Local API, and an ordinary duplicate still works', async () => {
    const a = await mk('Scope duplicate source', 'a')
    const before = (await payload.count({ collection: 'events' })).totalDocs
    await expect(payload.duplicate({ collection: 'events', id: a.id, data: { site: 'b' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect((await rest(curatorA, 'POST', `/events/${a.id}/duplicate`, { site: 'b' })).status).toBe(404)
    expect((await payload.count({ collection: 'events' })).totalDocs).toBe(before)
    const copy = (await payload.duplicate({ collection: 'events', id: a.id, ...as(curatorA) })) as unknown as EventDoc
    expect((await get(copy.id)).site).toBe('a')
  })

  it('a restore that would put the event on site B is refused for a site A curator, and allowed for a curator of both', async () => {
    const a = await mk('Scope restore', 'a')
    await payload.update({ collection: 'events', id: a.id, data: { summary: 'first' } as never, ...as(platform) })
    await payload.update({ collection: 'events', id: a.id, data: { site: 'b', summary: 'on b' } as never, ...as(platform) })
    await payload.update({ collection: 'events', id: a.id, data: { site: 'a', summary: 'back on a' } as never, ...as(platform) })
    const { docs } = await payload.findVersions({ collection: 'events', where: { parent: { equals: a.id } }, sort: '-updatedAt', limit: 0, pagination: false, depth: 0 })
    const onB = docs.find((v) => (v.version as EventDoc).site === 'b')!
    const onA = docs.find((v) => (v.version as EventDoc).summary === 'first')!
    expect(onB && onA).toBeTruthy()
    await expect(payload.restoreVersion({ collection: 'events', id: String(onB.id), ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect((await rest(curatorA, 'POST', `/events/versions/${onB.id}`)).status).toBe(404)
    expect((await get(a.id)).site).toBe('a')
    // Restoring a version on the curator's own site still works.
    await payload.restoreVersion({ collection: 'events', id: String(onA.id), ...as(curatorA) })
    expect((await get(a.id)).summary).toBe('first')
    await payload.restoreVersion({ collection: 'events', id: String(onB.id), ...as(curatorAB) })
    expect((await get(a.id)).site).toBe('b')
  })

  it('skipping access with a user still checks that user; server code with no user may save anywhere', async () => {
    const a = await mk('Scope override own', 'a')
    await expect(payload.create({ collection: 'events', data: { name: 'Scope override B', site: 'b' } as never, overrideAccess: true, user: curatorA as never })).rejects.toMatchObject({ status: 404 })
    await expect(payload.update({ collection: 'events', id: a.id, data: { site: 'b' } as never, overrideAccess: true, user: curatorA as never })).rejects.toMatchObject({ status: 404 })
    expect(await named('Scope override B')).toBe(0)
    expect((await get(a.id)).site).toBe('a')
    // No context value can switch the check off.
    await expect(payload.update({ collection: 'events', id: a.id, data: { site: 'b' } as never, context: { eventsAccessSkipped: true }, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect((await get(a.id)).site).toBe('a')
    // Server code that skips access and passes no user (the Local API default).
    await payload.update({ collection: 'events', id: a.id, data: { site: 'b' } as never })
    expect((await get(a.id)).site).toBe('b')
    expect((await mk('Scope server B', 'b')).site).toBe('b')
  })

  it('a caller with no user and access checked is held to what the rule allows without one', async () => {
    const anonSiteA: Access = (args) => (args.req.user ? siteRule(args) : { site: { in: ['a'] } })
    await withRule(anonSiteA, async () => {
      await expect(payload.create({ collection: 'events', data: { name: 'Scope anon B', site: 'b' } as never, overrideAccess: false })).rejects.toMatchObject({ status: 404 })
      const ok = (await payload.create({ collection: 'events', data: { name: 'Scope anon A', site: 'a' } as never, overrideAccess: false })) as unknown as EventDoc
      expect(ok.site).toBe('a')
    })
    expect(await named('Scope anon B')).toBe(0)
  })

  it('normal flows still work: a site A curator creates and edits site A events, and the caller’s context is left alone', async () => {
    const context = { mine: true }
    const created = (await payload.create({ collection: 'events', data: { name: 'Scope own new', site: 'a' } as never, context, ...as(curatorA) })) as unknown as EventDoc
    await payload.update({ collection: 'events', id: created.id, data: { summary: 'Edited', site: 'a' } as never, context, ...as(curatorA) })
    expect(context).toEqual({ mine: true })
    const viaRest = await rest(curatorA, 'POST', '/events', { name: 'Scope own rest', site: 'a' })
    expect(viaRest.status).toBe(201)
    expect((await rest(curatorA, 'PATCH', `/events/${viaRest.body!.doc.id}?draft=true`, { summary: 'Draft edit' })).status).toBe(200)
    expect((await get(created.id)).summary).toBe('Edited')
  })

  it('a platform admin and a curator of both sites move events between sites', async () => {
    const a = await mk('Scope both move', 'a')
    await payload.update({ collection: 'events', id: a.id, data: { site: 'b' } as never, ...as(curatorAB) })
    expect((await get(a.id)).site).toBe('b')
    expect((await rest(platform, 'PATCH', `/events/${a.id}`, { site: 'c' })).status).toBe(200)
    expect((await get(a.id)).site).toBe('c')
    expect((await rest(curatorAB, 'POST', '/events', { name: 'Scope both new', site: 'b' })).status).toBe(201)
  })

  it('an odd or failing rule answer at the check refuses the save', async () => {
    const a = await mk('Scope odd answers', 'a')
    let calls = 0
    const flaky: Access = (args) => {
      if (calls++ === 0) return siteRule(args)
      throw new Error('directory down')
    }
    await withRule(flaky, async () => {
      await expect(payload.update({ collection: 'events', id: a.id, data: { summary: 'x' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    })
    // An operator the plugin can't work out on a changed field is a no. On fields the write leaves alone, the
    // database answers, so any query works there.
    await withRule((() => ({ site: { like: 'a' } })) as Access, async () => {
      await expect(payload.create({ collection: 'events', data: { name: 'Scope like', site: 'a' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
      await payload.update({ collection: 'events', id: a.id, data: { summary: 'Fine' } as never, ...as(curatorA) })
    })
    expect(await named('Scope like')).toBe(0)
    expect((await get(a.id)).summary).toBe('Fine')
    // `or` and `and` are read as written.
    await withRule((() => ({ or: [{ site: { equals: 'a' } }, { site: { equals: 'c' } }] })) as Access, async () => {
      expect((await payload.create({ collection: 'events', data: { name: 'Scope or C', site: 'c' } as never, ...as(curatorA) })).id).toBeTruthy()
      await expect(payload.create({ collection: 'events', data: { name: 'Scope or B', site: 'b' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    })
  })
})

describe('a new or moved date must join an event the caller may change (2026-12-08)', () => {
  it('Local API and REST: a site A curator can’t add a date to a site B event', async () => {
    const b = await mk('Scope date B', 'b', { reusable: true })
    await expect(payload.create({ collection: 'event-dates', data: { event: b.id, starts } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect((await rest(curatorA, 'POST', '/event-dates', { event: b.id, starts })).status).toBe(404)
    await expect(payload.create({ collection: 'event-dates', data: { event: b.id, starts } as never, overrideAccess: true, user: curatorA as never })).rejects.toMatchObject({ status: 404 })
    expect(await datesOf(b.id)).toBe(0)
  })

  it('Local API, REST and bulk: a site A curator can’t move their own date onto a site B event', async () => {
    const a = await mk('Scope date own', 'a', { reusable: true })
    const b = await mk('Scope date target B', 'b', { reusable: true })
    const d1 = await mkDate(a, 1)
    const d2 = await mkDate(a, 2)
    await expect(payload.update({ collection: 'event-dates', id: d1.id, data: { event: b.id } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect((await rest(curatorA, 'PATCH', `/event-dates/${d1.id}`, { event: b.id })).status).toBe(404)
    const res = await payload.update({ collection: 'event-dates', where: { id: { in: [d1.id, d2.id] } }, data: { event: b.id } as never, ...as(curatorA) })
    expect(res.docs).toHaveLength(0)
    const viaRest = await rest(curatorA, 'PATCH', `/event-dates?where[id][in][0]=${d1.id}&where[id][in][1]=${d2.id}`, { event: b.id })
    expect(viaRest.body?.docs ?? []).toHaveLength(0)
    for (const d of [d1, d2]) expect(await date(d.id)).toMatchObject({ event: a.id, site: 'a' })
    expect(await datesOf(b.id)).toBe(0)
  })

  it('a missing event and one outside the scope get the same answer', async () => {
    const b = await mk('Scope date oracle B', 'b', { reusable: true })
    const missing = '0123456789abcdef01234567'
    const outside = await rest(curatorA, 'POST', '/event-dates', { event: b.id, starts })
    const none = await rest(curatorA, 'POST', '/event-dates', { event: missing, starts })
    expect(outside.status).toBe(404)
    expect(none.status).toBe(404)
    expect(none.body).toEqual(outside.body)
  })

  it('normal flows still work: own-site dates, moves between own events, and a curator of both sites across them', async () => {
    const a = await mk('Scope date flows A', 'a', { reusable: true })
    const a2 = await mk('Scope date flows A two', 'a', { reusable: true })
    const b = await mk('Scope date flows B', 'b', { reusable: true })
    const d = (await payload.create({ collection: 'event-dates', data: { event: a.id, starts } as never, ...as(curatorA) })) as unknown as EventDateDoc
    expect((await rest(curatorA, 'POST', '/event-dates', { event: a.id, starts: '2031-06-01T17:00:00Z' })).status).toBe(201)
    await payload.update({ collection: 'event-dates', id: d.id, data: { event: a2.id } as never, ...as(curatorA) })
    expect((await rest(curatorA, 'PATCH', `/event-dates/${d.id}`, { notes: 'Edited' })).status).toBe(200)
    expect(await date(d.id)).toMatchObject({ event: a2.id, site: 'a', notes: 'Edited' })
    await payload.update({ collection: 'event-dates', id: d.id, data: { event: b.id } as never, ...as(curatorAB) })
    expect(await date(d.id)).toMatchObject({ event: b.id, site: 'b' })
    expect((await rest(platform, 'POST', '/event-dates', { event: b.id, starts: '2031-07-01T17:00:00Z' })).status).toBe(201)
    // Server code with no user adds a date anywhere.
    expect((await mkDate(b, 8)).site).toBe('b')
  })
})

describe('wouldBeInside works out a query on values not saved yet (2026-12-08)', () => {
  const req = {} as PayloadRequest
  const inside = (scope: unknown, doc: Record<string, unknown>) => wouldBeInside(req, 'events', scope as Where, doc)

  it('reads equals, not_equals, in, not_in and exists, on single values, lists and loaded relationships', async () => {
    expect(await inside({ site: { equals: 'a' } }, { site: 'a' })).toBe(true)
    expect(await inside({ site: { equals: 'a' } }, { site: { id: 'a', name: 'Loaded' } })).toBe(true)
    expect(await inside({ site: { equals: 'a' } }, { site: 'b' })).toBe(false)
    expect(await inside({ site: { not_equals: 'b' } }, { site: 'a' })).toBe(true)
    // A list is inside only when every value is.
    expect(await inside({ site: { in: ['a', 'c'] } }, { site: ['a', 'c'] })).toBe(true)
    expect(await inside({ site: { in: ['a', 'c'] } }, { site: ['b', 'c'] })).toBe(false)
    expect(await inside({ site: { equals: 'a' } }, { site: ['a', 'b'] })).toBe(false)
    expect(await inside({ site: { in: ['a'] } }, { site: [] })).toBe(false)
    expect(await inside({ site: { in: ['a'] } }, { site: ['b'] })).toBe(false)
    expect(await inside({ site: { in: [] } }, { site: 'a' })).toBe(false)
    expect(await inside({ site: { not_in: ['b'] } }, { site: ['a', 'b'] })).toBe(false)
    expect(await inside({ site: { exists: true } }, { site: 'a' })).toBe(true)
    expect(await inside({ site: { exists: true } }, {})).toBe(false)
    expect(await inside({ site: { in: ['a'] }, kind: { equals: 'x' } }, { site: 'a', kind: 'y' })).toBe(false)
  })

  it('counts anything it can’t read as outside', async () => {
    for (const scope of [{}, { site: {} }, { site: 'a' }, { site: { like: 'a' } }, { 'site.name': { equals: 'a' } }, { and: [] }, { or: 'a' }, { site: { in: 'a' } }, { site: { equals: undefined } }])
      expect(await inside(scope, { site: 'a' }), JSON.stringify(scope)).toBe(false)
  })
})

describe('the saved result is checked again after the site’s own hooks run (2026-12-08, review)', () => {
  it('a field hook that moves an event to site B after the check: the edit and the create are undone', async () => {
    const a = await mk('After hook own', 'a')
    await hosting(
      () => (hostSite = 'b'),
      async () => {
        await expect(payload.update({ collection: 'events', id: a.id, data: { summary: 'Edited' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
        expect((await rest(curatorA, 'PATCH', `/events/${a.id}`, { summary: 'Edited' })).status).toBe(404)
        expect((await rest(curatorA, 'PATCH', `/events/${a.id}?draft=true`, { summary: 'Edited' })).status).toBe(404)
        expect((await rest(curatorA, 'POST', '/events', { name: 'After hook new', site: 'a' })).status).toBe(404)
        await expect(payload.create({ collection: 'events', data: { name: 'After hook new', site: 'a' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
      },
    )
    expect(await get(a.id)).toMatchObject({ site: 'a' })
    expect((await get(a.id)).summary ?? null).toBeNull()
    expect(await named('After hook new')).toBe(0)
    const { totalDocs } = await payload.countVersions({ collection: 'events', where: { and: [{ parent: { equals: a.id } }, { 'version.site': { equals: 'b' } }] } })
    expect(totalDocs).toBe(0)
  })

  it('a bulk edit where the hook moves the events: the whole edit is undone, Local API and REST', async () => {
    const a1 = await mk('After hook bulk one', 'a')
    const a2 = await mk('After hook bulk two', 'a')
    await hosting(
      () => (hostSite = 'b'),
      async () => {
        await expect(payload.update({ collection: 'events', where: { id: { in: [a1.id, a2.id] } }, data: { summary: 'Bulk' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
        expect((await rest(curatorA, 'PATCH', `/events?where[id][in][0]=${a1.id}&where[id][in][1]=${a2.id}`, { summary: 'Bulk' })).status).toBe(404)
      },
    )
    for (const id of [a1.id, a2.id]) {
      expect((await get(id)).site).toBe('a')
      expect((await get(id)).summary ?? null).toBeNull()
    }
  })

  it('a field hook that puts a date on a site B event after the check: the create and the edit are undone', async () => {
    const a = await mk('After hook date own', 'a', { reusable: true })
    const b = await mk('After hook date B', 'b', { reusable: true })
    const d = await mkDate(a, 3)
    await hosting(
      () => (hostEvent = String(b.id)),
      async () => {
        await expect(payload.create({ collection: 'event-dates', data: { event: a.id, starts } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
        expect((await rest(curatorA, 'POST', '/event-dates', { event: a.id, starts })).status).toBe(404)
        await expect(payload.update({ collection: 'event-dates', id: d.id, data: { notes: 'Edited' } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
      },
    )
    expect(await datesOf(b.id)).toBe(0)
    expect(await datesOf(a.id)).toBe(1)
    expect(await date(d.id)).toMatchObject({ event: a.id, site: 'a' })
    expect((await date(d.id)).notes ?? null).toBeNull()
  })

  it('the same hooks are fine for callers allowed there, and for server code with no user', async () => {
    const a = await mk('After hook allowed', 'a')
    await hosting(
      () => (hostSite = 'b'),
      async () => {
        await payload.update({ collection: 'events', id: a.id, data: { summary: 'Both sites' } as never, ...as(curatorAB) })
        expect((await get(a.id)).site).toBe('b')
        expect((await mk('After hook server', 'a')).site).toBe('b')
      },
    )
  })
})

describe('only the plugin can mark a write as its own (2026-12-08, review)', () => {
  it('a context flag from the caller changes nothing: the scope, the locked fields and the source all apply', async () => {
    const a = await mk('Flag own', 'a', { reusable: true })
    const b = await mk('Flag B', 'b', { reusable: true })
    const flag = { context: { eventsInternal: true }, ...as(curatorA) }
    await expect(payload.create({ collection: 'events', data: { name: 'Flag new B', site: 'b' } as never, ...flag })).rejects.toMatchObject({ status: 404 })
    await expect(payload.update({ collection: 'events', id: a.id, data: { site: 'b' } as never, ...flag })).rejects.toMatchObject({ status: 404 })
    await expect(payload.create({ collection: 'event-dates', data: { event: b.id, starts } as never, ...flag })).rejects.toMatchObject({ status: 404 })
    const d = (await payload.create({ collection: 'event-dates', data: { event: a.id, starts, source: 'rule', slot: 'x' } as never, ...flag })) as unknown as EventDateDoc
    expect(await date(d.id)).toMatchObject({ source: 'manual' })
    await payload.update({ collection: 'events', id: a.id, data: { formerSlugs: ['taken'] } as never, context: { eventsInternal: true } })
    expect((await get(a.id)).formerSlugs ?? []).toEqual([])
    expect((await get(a.id)).site).toBe('a')
    expect(await named('Flag new B')).toBe(0)
    expect(await datesOf(b.id)).toBe(0)
  })

  it('a nested save from a site hook during the plugin’s own date writes is checked as the user', async () => {
    const other = await mk('Nested other own', 'a')
    const weekly = { every: 1, unit: 'week', weekdays: ['TH'], time: '19:00', durationMinutes: 120, ends: 'never', timezone: 'America/Phoenix', from: new Date().toISOString().slice(0, 10) }
    await hosting(
      () => (hostNested = { id: String(other.id), site: 'b' }),
      async () => {
        await expect(payload.create({ collection: 'events', data: { name: 'Nested recurring', site: 'a', recurring: true, rule: weekly, _status: 'published' } as never, draft: false, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
      },
    )
    expect((await get(other.id)).site).toBe('a')
    expect(await named('Nested recurring')).toBe(0)
  })

  it('the plugin’s own writes still work for a curator: a recurring event’s dates, a rule change, and a split', async () => {
    const weekly = { every: 1, unit: 'week', weekdays: ['TH'], time: '19:00', durationMinutes: 120, ends: 'never', timezone: 'America/Phoenix', from: new Date().toISOString().slice(0, 10) }
    const res = await rest(curatorA, 'POST', '/events', { name: 'Own recurring', site: 'a', recurring: true, rule: weekly, _status: 'published' })
    expect(res.status).toBe(201)
    const id = res.body!.doc.id
    const made = (await payload.find({ collection: 'event-dates', where: { event: { equals: id } }, limit: 0, pagination: false, depth: 0 })).docs as unknown as EventDateDoc[]
    expect(made.length).toBeGreaterThan(10)
    for (const d of made) expect(d).toMatchObject({ source: 'rule', site: 'a' })
    expect((await rest(curatorA, 'PATCH', `/events/${id}`, { rule: { ...weekly, time: '18:00' } })).status).toBe(200)
    const redone = (await payload.find({ collection: 'event-dates', where: { event: { equals: id } }, limit: 0, pagination: false, depth: 0 })).docs as unknown as EventDateDoc[]
    expect(redone.every((d) => d.source === 'rule' && !d.edited && new Date(d.starts).getUTCHours() === 1)).toBe(true)
    const split = await rest(curatorA, 'POST', `/events/${id}/arrange`, { allIndividual: true, apply: true })
    expect(split.status).toBe(200)
  })
})

describe('a query that limits nothing is a no (2026-12-08, review)', () => {
  const orRule: Access = ({ req }) => {
    const u = req.user as unknown as Who | null
    if (u?.role === 'platform') return true
    return { or: (u?.sites ?? []).map((s) => ({ site: { equals: s } })) }
  }

  it('a curator with no sites can’t add, move or delete dates on site B events, or rename one', async () => {
    const b = await mk('Empty or B', 'b', { reusable: true })
    const b2 = await mk('Empty or B two', 'b', { reusable: true })
    const d = await mkDate(b, 4)
    await withRule(orRule, async () => {
      await expect(payload.create({ collection: 'event-dates', data: { event: b.id, starts } as never, ...as(curatorNone) })).rejects.toMatchObject({ status: 403 })
      await expect(payload.update({ collection: 'event-dates', id: d.id, data: { event: b2.id } as never, ...as(curatorNone) })).rejects.toMatchObject({ status: 403 })
      await expect(payload.delete({ collection: 'event-dates', id: d.id, ...as(curatorNone) })).rejects.toMatchObject({ status: 403 })
      await expect(payload.update({ collection: 'events', id: b.id, data: { name: 'Renamed' } as never, ...as(curatorNone) })).rejects.toMatchObject({ status: 403 })
      expect((await rest(curatorNone, 'PATCH', `/events/${b.id}`, { name: 'Renamed' })).status).toBe(403)
      // The same rule still scopes a curator who has sites.
      await payload.update({ collection: 'events', id: (await mk('Empty or A', 'a')).id, data: { summary: 'ok' } as never, ...as(curatorA) })
    })
    expect(await get(b.id)).toMatchObject({ name: 'Empty or B' })
    expect(await date(d.id)).toMatchObject({ event: b.id })
    expect(await datesOf(b.id)).toBe(1)
  })

  it('empty and degenerate shapes are not queries', () => {
    for (const w of [{}, { or: [] }, { and: [] }, { site: {} }, { site: { in: [undefined] } }, { site: { in: [''] } }, { site: { in: [null] } }, { site: { in: ['a', ''] } }, { site: { equals: '' } }, { site: { equals: null } }, { site: { in: 'a' } }, { site: { not_in: [undefined] } }, { site: { like: '' } }, { site: { contains: '' } }, { site: { greater_than: '' } }, { site: { like: null } }, { site: { not_like: '' } }, { site: { equals: [] } }, { site: { equals: {} } }, { site: { not_equals: ['a'] } }, { site: { in: [['a']] } }, { site: { exists: 'yes' } }, { or: [{}] }, { and: [{ site: { in: ['a'] } }, {}] }, { site: { equals: undefined } }, { site: { made_up: 'a' } }, { site: 'a' }])
      expect(asWhere(w), JSON.stringify(w)).toBeNull()
    for (const w of [{ site: { not_equals: '' } }, { site: { not_equals: null } }, { site: { not_in: [null] } }, { site: { exists: true } }, { site: { like: 'a' } }, { site: { in: [] } }, { or: [{ site: { equals: 'a' } }] }, { and: [{ site: { in: ['a'] } }, { name: { exists: true } }] }]) expect(asWhere(w), JSON.stringify(w)).toEqual(w)
  })
})

describe('values a field can’t hold, and lists (2026-12-08, review)', () => {
  it('a list or an object sent for the text site is refused cleanly, never a 500', async () => {
    await expect(payload.create({ collection: 'events', data: { name: 'Odd site list', site: ['a'] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    await expect(payload.create({ collection: 'events', data: { name: 'Odd site object', site: { id: 'a' } } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
    expect((await rest(curatorA, 'POST', '/events', { name: 'Odd site rest', site: ['a'] })).status).toBe(404)
    for (const n of ['Odd site list', 'Odd site object', 'Odd site rest']) expect(await named(n)).toBe(0)
  })

  it('a list field is inside the query only when every value is', async () => {
    const a = await mk('Regions own', 'a', { regions: ['north'] })
    await withRule((() => ({ regions: { in: ['north'] } })) as Access, async () => {
      await expect(payload.create({ collection: 'events', data: { name: 'Regions both', site: 'a', regions: ['north', 'south'] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
      await expect(payload.update({ collection: 'events', id: a.id, data: { regions: ['north', 'south'] } as never, ...as(curatorA) })).rejects.toMatchObject({ status: 404 })
      expect((await payload.create({ collection: 'events', data: { name: 'Regions north', site: 'a', regions: ['north'] } as never, ...as(curatorA) })).id).toBeTruthy()
    })
    expect(await named('Regions both')).toBe(0)
    expect((await get(a.id)).regions).toEqual(['north'])
  })
})

describe('plugin writes for a user, transactions, nested deletes, values and skip-sync (2026-12-08, second review)', () => {
  const weekly = () => ({ every: 1, unit: 'week', weekdays: ['TH'], time: '19:00', durationMinutes: 120, ends: 'never', timezone: 'America/Phoenix', from: new Date().toISOString().slice(0, 10) })
  const dateIds = async (id: unknown) => (await payload.find({ collection: 'event-dates', where: { event: { equals: id } }, limit: 0, pagination: false, depth: 0 })).docs.map((d) => String(d.id)).sort()

  it('a split for a curator is checked: a hook that moves the new event to site B undoes the whole split', async () => {
    const e = await mk('Split own', 'a', { reusable: true })
    await mkDate(e, 1)
    const d2 = await mkDate(e, 2)
    await hosting(
      () => (hostSite = 'b'),
      async () => {
        expect((await rest(curatorA, 'POST', `/events/${e.id}/arrange`, { buckets: [{ name: 'Split new', dates: [String(d2.id)] }], apply: true })).status).toBe(404)
      },
    )
    expect(await named('Split new')).toBe(0)
    expect(await date(d2.id)).toMatchObject({ event: e.id, site: 'a' })
    expect(await datesOf(e.id)).toBe(2)
  })

  it('a merge for a curator is checked: a hook that moves the kept event to site B undoes the merge', async () => {
    const into = await mk('Merge own into', 'a')
    const from = await mk('Merge own from', 'a', { reusable: true })
    const d = await mkDate(from, 3)
    await hosting(
      () => (hostSite = 'b'),
      async () => {
        expect((await rest(curatorA, 'POST', '/events/merge', { into: String(into.id), from: [String(from.id)], apply: true })).status).toBe(404)
      },
    )
    expect(await get(into.id)).toMatchObject({ site: 'a' })
    expect((await get(from.id)).name).toBe('Merge own from')
    expect(await date(d.id)).toMatchObject({ event: from.id })
  })

  it('a curator’s rule change is checked: a hook that puts the new dates on a site B event undoes it', async () => {
    const r = await mk('Rule own', 'a', { recurring: true, rule: weekly() })
    const b = await mk('Rule target B', 'b', { reusable: true })
    const before = await dateIds(r.id)
    await hosting(
      () => (hostEvent = String(b.id)),
      async () => {
        expect((await rest(curatorA, 'PATCH', `/events/${r.id}`, { rule: { ...weekly(), time: '18:00' } })).status).toBe(404)
      },
    )
    expect(await datesOf(b.id)).toBe(0)
    expect(await dateIds(r.id)).toEqual(before)
    expect((await get(r.id)).rule?.time).toBe('19:00')
  })

  it('a nightly top-up, with no user, still makes dates', async () => {
    const r = await mk('Top-up own', 'a', { recurring: true, rule: weekly() })
    const first = (await dateIds(r.id))[0]!
    await payload.delete({ collection: 'event-dates', id: first })
    expect((await topUpRecurring(payload)).created).toBeGreaterThan(0)
  })

  it('without a transaction, a scoped save is refused before anything is written; true and server code still save', async () => {
    const a = await mk('No transaction own', 'a', { reusable: true })
    const noTx = { disableTransaction: true, ...as(curatorA) }
    await expect(payload.update({ collection: 'events', id: a.id, data: { summary: 'No tx' } as never, ...noTx })).rejects.toMatchObject({ status: 403 })
    await expect(payload.create({ collection: 'events', data: { name: 'No transaction new', site: 'a' } as never, ...noTx })).rejects.toMatchObject({ status: 403 })
    await expect(payload.create({ collection: 'event-dates', data: { event: a.id, starts } as never, ...noTx })).rejects.toMatchObject({ status: 403 })
    const d = await mkDate(a, 5)
    await expect(payload.update({ collection: 'event-dates', id: d.id, data: { notes: 'No tx' } as never, ...noTx })).rejects.toMatchObject({ status: 403 })
    expect((await get(a.id)).summary ?? null).toBeNull()
    expect(await named('No transaction new')).toBe(0)
    expect(await datesOf(a.id)).toBe(1)
    expect((await date(d.id)).notes ?? null).toBeNull()
    await payload.update({ collection: 'events', id: a.id, data: { summary: 'Platform' } as never, disableTransaction: true, ...as(platform) })
    await payload.update({ collection: 'events', id: a.id, data: { notes: 'x', summary: 'Server' } as never, disableTransaction: true })
    expect((await get(a.id)).summary).toBe('Server')
  })

  it('a nested delete from a hook during the plugin’s own write still asks protectDate', async () => {
    const holder = await mk('Nested delete holder', 'a', { reusable: true })
    const booked = (await payload.create({ collection: 'event-dates', data: { event: holder.id, starts, notes: 'booked' } as never })) as unknown as EventDateDoc
    const x = await mk('Nested delete x', 'a')
    const y = await mk('Nested delete y', 'a')
    hostOutcomes.length = 0
    await hosting(
      () => (hostOnEvent = { target: String(y.id), run: (req) => payload.delete({ collection: 'event-dates', id: booked.id, overrideAccess: false, user: req.user, req }) }),
      async () => {
        expect((await rest(curatorA, 'PATCH', `/events/${x.id}`, { notDuplicateOf: [y.id] })).status).toBe(200)
      },
    )
    expect(hostOutcomes).toEqual([{ ok: false, status: 400 }])
    expect((await date(booked.id)).id).toBe(booked.id)
  })

  it('a rule on a polymorphic value lets a rename through and refuses a move of that value', async () => {
    const own = (await payload.create({ collection: 'events', data: { name: 'Place own', site: 'a', place: { relationTo: 'users', value: curatorA.id }, _status: 'published' } as never, draft: false })) as unknown as EventDoc
    await withRule((() => ({ 'place.value': { in: [curatorA.id] } })) as Access, async () => {
      expect((await rest(curatorA, 'PATCH', `/events/${own.id}`, { name: 'Place renamed' })).status).toBe(200)
      await payload.update({ collection: 'events', id: own.id, data: { summary: 'Local edit' } as never, ...as(curatorA) })
      expect((await rest(curatorA, 'PATCH', `/events/${own.id}`, { place: { relationTo: 'users', value: platform.id } })).status).toBe(404)
    })
    expect(await get(own.id)).toMatchObject({ name: 'Place renamed', summary: 'Local edit' })
  })

  it('a skip-sync flag in the caller’s context does nothing: a rule change still redoes the dates', async () => {
    const r = await mk('Skip own', 'a', { recurring: true, rule: weekly() })
    const before = await dateIds(r.id)
    await payload.update({ collection: 'events', id: r.id, data: { rule: { ...weekly(), weekdays: ['MO'] } } as never, context: { eventsSkipSync: true }, ...as(curatorA) })
    const after = (await payload.find({ collection: 'event-dates', where: { event: { equals: r.id } }, limit: 0, pagination: false, depth: 0 })).docs as unknown as EventDateDoc[]
    expect(after.map((d) => String(d.id)).sort()).not.toEqual(before)
    expect(after.every((d) => new Date(d.starts).getUTCDay() === 2)).toBe(true) // Monday 19:00 Phoenix = Tuesday 02:00 UTC
  })
})

describe('third review: blank operators, lost transactions, made-up ids, values the database can’t compare (2026-12-08)', () => {
  it('a rule whose query only names an empty value grants nothing, single or bulk', async () => {
    const b = await mk('Blank like B', 'b')
    for (const answer of [{ site: { like: '' } }, { site: { contains: '' } }, { site: { greater_than: '' } }])
      await withRule((({ req }) => ((req.user as unknown as Who | null)?.role === 'curator' ? answer : false)) as Access, async () => {
        await expect(payload.update({ collection: 'events', id: b.id, data: { summary: 'Blank' } as never, ...as(curatorNone) }), JSON.stringify(answer)).rejects.toMatchObject({ status: 403 })
        const bulk = await payload.update({ collection: 'events', where: { id: { equals: b.id } }, data: { summary: 'Blank' } as never, ...as(curatorNone) }).catch((e) => ({ docs: [], status: e.status }))
        expect(bulk.docs, JSON.stringify(answer)).toHaveLength(0)
        expect((await rest(curatorNone, 'PATCH', `/events/${b.id}`, { summary: 'Blank' })).status).toBe(403)
      })
    expect((await get(b.id)).summary ?? null).toBeNull()
  })

  it('a site hook whose failed nested write ends the transaction: the save is refused before it’s written', async () => {
    const a = await mk('Lost transaction own', 'a')
    const b = await mk('Lost transaction B', 'b')
    await hosting(
      () => {
        hostSite = 'b'
        hostBefore = (req) => payload.update({ collection: 'events', id: b.id, data: { summary: 'Nope' } as never, overrideAccess: false, user: req.user, req })
      },
      async () => {
        const res = await rest(curatorA, 'PATCH', `/events/${a.id}`, { name: 'Lost transaction renamed' })
        expect(res.status).toBe(403)
        expect(res.body?.errors?.[0]?.message).toMatch(/wasn’t saved/)
      },
    )
    expect(await get(a.id)).toMatchObject({ site: 'a', name: 'Lost transaction own' })
    expect((await get(b.id)).summary ?? null).toBeNull()
  })

  it('if the transaction ends after the last check, the refusal says the save may have been kept', async () => {
    const a = await mk('Late loss own', 'a')
    const b = await mk('Late loss B', 'b')
    await hosting(
      () => {
        hostSite = 'b'
        hostFieldBefore = (req) => payload.update({ collection: 'events', id: b.id, data: { summary: 'Nope' } as never, overrideAccess: false, user: req.user, req })
      },
      async () => {
        const res = await rest(curatorA, 'PATCH', `/events/${a.id}`, { summary: 'Late loss' })
        expect(res.status).toBe(500)
        expect(res.body?.errors?.[0]?.message).toMatch(/may have been kept/)
      },
    )
  })

  it('a made-up or finished transaction id counts as none', async () => {
    const a = await mk('Made-up transaction own', 'a', { reusable: true })
    // A fresh request each time: a refused save ends the request's transaction id, and the next save would start a real one.
    const withId = async (id: unknown) => {
      const req = (await createLocalReq({ user: curatorA as never }, payload)) as PayloadRequest
      req.user = curatorA as never
      req.transactionID = id as never
      return req
    }
    for (const id of ['fake-tx', 'fake-tx-promise']) {
      const make = () => withId(id === 'fake-tx' ? id : Promise.resolve(id))
      await expect(payload.update({ collection: 'events', id: a.id, data: { summary: 'Made up' } as never, overrideAccess: false, user: curatorA as never, req: await make() })).rejects.toMatchObject({ status: 403 })
      await expect(payload.create({ collection: 'event-dates', data: { event: a.id, starts } as never, overrideAccess: false, user: curatorA as never, req: await make() })).rejects.toMatchObject({ status: 403 })
    }
    const done = (await createLocalReq({ user: curatorA as never }, payload)) as PayloadRequest
    await initTransaction(done)
    const finished = done.transactionID
    await commitTransaction(done)
    done.transactionID = finished
    done.user = curatorA as never
    await expect(payload.update({ collection: 'events', id: a.id, data: { summary: 'Finished' } as never, overrideAccess: false, user: curatorA as never, req: done })).rejects.toMatchObject({ status: 403 })
    expect((await get(a.id)).summary ?? null).toBeNull()
    expect(await datesOf(a.id)).toBe(0)
  })

  it('a rule answering a list or object for equals is a clean 403, never a 500', async () => {
    const a = await mk('Odd equals own', 'a')
    for (const answer of [{ site: { equals: [] } }, { site: { equals: {} } }, { site: { not_equals: ['a'] } }])
      await withRule((() => answer) as Access, async () => {
        await expect(payload.update({ collection: 'events', id: a.id, data: { summary: 'Odd' } as never, ...as(curatorA) }), JSON.stringify(answer)).rejects.toMatchObject({ status: 403 })
        expect((await rest(curatorA, 'PATCH', `/events/${a.id}`, { summary: 'Odd' })).status, JSON.stringify(answer)).toBe(403)
      })
    expect((await get(a.id)).summary ?? null).toBeNull()
  })
})
