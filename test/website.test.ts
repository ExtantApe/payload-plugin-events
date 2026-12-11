import { configToSchema } from '@payloadcms/graphql'
import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { createRequire } from 'node:module'
import { buildConfig, createLocalReq, getPayload, handleEndpoints, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { events, findSimilar, type EventDoc } from '../src/index.js'
import { safeHttpUrl } from '../src/url.js'

// The same copy of graphql that Payload's schema was built with.
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')

/**
 * An event's website holds an http or https web address only. Every write route refuses anything else,
 * drafts included. Reads that run the field's afterRead hook return null for old invalid values. A made-up
 * install with one editor, on its own in-memory database, stopped at the end, so nothing is left behind.
 */
type Who = { id: string; collection: 'users'; email: string }
const PASSWORD = 'correct-horse-battery'
let payload: Payload
let mongo: MongoMemoryReplSet
let editor: Who
let token = ''

// Values no link field should keep, in the spellings browsers accept (after Whitehat's URL scheme check canaries).
const UNSAFE = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  ' java\tscript:alert(1)',
  'java\nscript:alert(1)',
  '\u0001javascript:alert(1)',
  'vbscript:x',
  'data:text/html,x',
  'file:///etc/hosts',
  'mailto:someone@example.invalid',
  '//evil.example',
  '/\\evil.example',
  '\\\\evil.example',
  'https://user:pw@evil.example',
  'https://@evil.example',
  'https://evil.example\u0000.example',
]

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('events-website'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [events({ media: false, defaultTimezone: 'America/Phoenix', access: { write: ({ req }) => Boolean(req.user) } })],
    }),
  })
  const u = (await payload.create({ collection: 'users', data: { email: 'editor@example.invalid', password: PASSWORD } as never })) as unknown as Who
  token = (await payload.login({ collection: 'users', data: { email: 'editor@example.invalid', password: PASSWORD } })).token!
  editor = { ...u, collection: 'users' }
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const rest = async (method: string, path: string, body?: unknown, signedIn = true) => {
  const res = await handleEndpoints({
    config: payload.config as never,
    request: new Request(`http://localhost/api${path}`, {
      method,
      headers: { ...(signedIn ? { Authorization: `JWT ${token}` } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  })
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null } // eslint-disable-line @typescript-eslint/no-explicit-any
}
const gql = async (source: string, variables?: Record<string, unknown>) => {
  const { schema } = configToSchema(payload.config)
  const req = (await createLocalReq({ user: editor as never }, payload)) as PayloadRequest
  req.user = editor as never
  req.payloadAPI = 'GraphQL'
  return (await graphql({ schema, source, variableValues: variables, contextValue: { req } })) as { data?: Record<string, any> | null; errors?: unknown[] } // eslint-disable-line @typescript-eslint/no-explicit-any
}
const as = () => ({ overrideAccess: false, user: editor as never })
const mk = (name: string, data: Record<string, unknown> = {}) =>
  payload.create({ collection: 'events', data: { name, _status: 'published', ...data } as never, draft: false }) as unknown as Promise<EventDoc>
/** What the database holds, past every hook: the event row and all its versions. */
const stored = async (id: unknown) => {
  const db = payload.db as unknown as { collections: Record<string, any>; versions: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
  const row = await db.collections.events.findOne({ _id: id }).lean()
  const versions = await db.versions.events.find({ parent: id }).lean()
  return [row?.website, ...versions.map((v: { version?: { website?: unknown } }) => v.version?.website)]
}
/** Writes a value straight into the database, as an older version of the plugin or a migration could have. */
const plant = async (id: unknown, value: string) => {
  const db = payload.db as unknown as { collections: Record<string, any>; versions: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
  await db.collections.events.updateOne({ _id: id }, { $set: { website: value } })
  await db.versions.events.updateMany({ parent: id }, { $set: { 'version.website': value } })
}
const isUnsafe = (v: unknown) => v !== null && v !== undefined && v !== '' && safeHttpUrl(v) === null

describe('the safe web address check', () => {
  it('takes http and https addresses and refuses every other scheme, protocol-relative links and sign-in details', () => {
    expect(safeHttpUrl('https://site.example/a?b=1')).toBe('https://site.example/a?b=1')
    expect(safeHttpUrl('HTTP://site.example')).toBe('HTTP://site.example')
    expect(safeHttpUrl('  https://site.example  ')).toBe('https://site.example')
    for (const v of UNSAFE) expect(safeHttpUrl(v), JSON.stringify(v)).toBeNull()
    for (const v of [null, undefined, 42, {}, '', '/relative', 'site.example']) expect(safeHttpUrl(v)).toBeNull()
  })

  // Before the fix, this table fails where the check returns the address instead of null.
  it.each([
    ['backslash in the path', 'https://site.example/a\\b'],
    ['backslash in the query', 'https://site.example/?q=a\\b'],
    ['backslash in the fragment', 'https://site.example/#a\\b'],
    ['backslash in the authority', 'https://site.example\\@other.example'],
    ['backslash right after the scheme', 'https://\\site.example'],
    ['U+202A', 'https://site.example/a\u202Ab'],
    ['U+202B', 'https://site.example/a\u202Bb'],
    ['U+202C', 'https://site.example/a\u202Cb'],
    ['U+202D', 'https://site.example/a\u202Db'],
    ['U+202E', 'https://site.example/a\u202Eb'],
    ['U+2066', 'https://site.example/a\u2066b'],
    ['U+2067', 'https://site.example/a\u2067b'],
    ['U+2068', 'https://site.example/a\u2068b'],
    ['U+2069', 'https://site.example/a\u2069b'],
    ['U+200B', 'https://site.example/a\u200Bb'],
    ['U+200C', 'https://site.example/a\u200Cb'],
    ['U+200D', 'https://site.example/a\u200Db'],
    ['U+2060', 'https://site.example/a\u2060b'],
    ['U+00AD soft hyphen', 'https://site.example/a\u00ADb'],
    ['U+034F combining grapheme joiner', 'https://site.example/a\u034Fb'],
    ['U+061C Arabic letter mark', 'https://site.example/a\u061Cb'],
    ['U+180E Mongolian vowel separator', 'https://site.example/a\u180Eb'],
    ['U+E0061 tag character', 'https://site.example/a\u{E0061}b'],
    ['U+E0000 reserved tag code point', 'https://site.example/a\u{E0000}b'],
    ['U+FEFF BOM in the path', 'https://site.example/a\uFEFFb'],
    ['U+FEFF BOM before the scheme', '\uFEFFhttps://site.example'],
    // Host-only rules (security review, 2026-12-11): a browser and another parser read these as different hosts.
    ['U+FE0F in the host', 'https://evil\uFE0F.example'],
    ['U+3164 Hangul filler in the host', 'https://evil\u3164.example'],
    ['U+E0100 variation selector in the host', 'https://evil\u{E0100}.example'],
    ['U+180B in the host', 'https://evil\u180B.example'],
    ['U+115F in the host', 'https://evil\u115F.example'],
    ['U+FFA0 in the host', 'https://evil\uFFA0.example'],
    ['U+17B4 in the host', 'https://evil\u17B4.example'],
    ['U+2800 braille blank in the host', 'https://evil\u2800.example'],
    ['U+0338 in the host', 'https://evil\u0338.example'],
    ['percent-encoded dot in the host', 'https://good.example%2Eevil.example'],
    ['percent-encoded ideographic dot in the host', 'https://good.example%E3%80%82evil.example'],
    ['percent-encoded zero-width space in the host', 'https://evil%E2%80%8B.example'],
    ['percent-encoded soft hyphen in the host', 'https://evil%C2%ADexample.org'],
    ['percent-encoded letter in the host', 'https://%65vil.example'],
    ['semicolon in the host', 'https://good.example;.evil.example'],
    ['quote in the host', 'https://good.example\'.evil.example'],
    ['brace in the host', 'https://good.example{.evil.example'],
    ['backtick in the host', 'https://good.example`.evil.example'],
    ['ideographic full stop in the host', 'https://good.example\u3002evil.example'],
    ['fullwidth full stop in the host', 'https://good.example\uFF0Eevil.example'],
    ['halfwidth ideographic full stop in the host', 'https://good.example\uFF61evil.example'],
    ...['\uFF1B', '\uFE54', '\u037E', '\uFF07', '\uFF02', '\uFF40', '\uFF5B', '\uFF5D', '\u29F5', '\u2216', '\u2571', '\u29F8'].map(
      (c): [string, string] => [`U+${c.codePointAt(0)!.toString(16).toUpperCase()} in the host`, `https://good.example${c}evil.example`],
    ),
    ['division slash in the host', 'https://evil.example\u2215good.example'],
    ['fraction slash in the host', 'https://evil.example\u2044good.example'],
  ])('refuses %s', (_label, value) => {
    expect(safeHttpUrl(value)).toBeNull()
  })

  it.each([
    ['an internationalized host', 'https://café.example'],
    ['an accented letter in the path', 'https://site.example/café'],
    ['an emoji in the query', 'https://site.example/?q=🦎'],
    ['a percent-encoded backslash', 'https://site.example/a%5Cb'],
    ['percent-encoding and a semicolon outside the host', 'https://site.example/a%20b;c?q=%65#x'],
    ['a port and a hyphenated host', 'https://my-site.example:8443/path'],
    ['a fullwidth Latin host', 'https://\uFF45\uFF58\uFF41\uFF4D\uFF50\uFF4C\uFF45.org/path'],
    ['an IPv6 literal with a port', 'http://[::1]:8080/'],
    ['an ordinary query and fragment', 'https://site.example/a?q=1#details'],
  ])('keeps %s as typed', (_label, value) => {
    expect(safeHttpUrl(value)).toBe(value)
  })
})

describe('an event website holds an http or https address only (2026-12-08)', () => {
  it('Local API: refuses an unsafe website on create, draft create, update, draft update and bulk update, and stores none of them', async () => {
    const ok = await mk('Website local ok', { website: '  https://expo.example/2031  ' })
    expect(ok.website).toBe('https://expo.example/2031')
    for (const value of UNSAFE) {
      const label = JSON.stringify(value)
      await expect(payload.create({ collection: 'events', data: { name: 'Website local bad', website: value } as never, ...as() }), label).rejects.toMatchObject({ status: 400 })
      await expect(payload.create({ collection: 'events', data: { name: 'Website local bad', website: value } as never, draft: true, ...as() }), label).rejects.toMatchObject({ status: 400 })
      await expect(payload.update({ collection: 'events', id: ok.id, data: { website: value } as never, ...as() }), label).rejects.toMatchObject({ status: 400 })
      await expect(payload.update({ collection: 'events', id: ok.id, data: { website: value } as never, draft: true, ...as() }), label).rejects.toMatchObject({ status: 400 })
      const bulk = await payload.update({ collection: 'events', where: { id: { equals: ok.id } }, data: { website: value } as never, ...as() })
      expect(bulk.docs, label).toHaveLength(0)
      expect(bulk.errors.length, label).toBe(1)
      // Server code that skips access gets the same answer.
      await expect(payload.update({ collection: 'events', id: ok.id, data: { website: value } as never, draft: true }), label).rejects.toMatchObject({ status: 400 })
    }
    expect((await payload.count({ collection: 'events', where: { name: { equals: 'Website local bad' } } })).totalDocs).toBe(0)
    expect((await stored(ok.id)).filter(isUnsafe)).toEqual([])
  })

  it('REST: refuses an unsafe website on create, draft create, edit, draft and autosave edits and bulk edits, and stores none of them', async () => {
    const ok = await mk('Website rest ok', { website: 'https://expo.example/rest' })
    for (const value of UNSAFE) {
      const label = JSON.stringify(value)
      expect((await rest('POST', '/events', { name: 'Website rest bad', website: value })).status, label).toBe(400)
      expect((await rest('POST', '/events?draft=true', { name: 'Website rest bad', website: value })).status, label).toBe(400)
      expect((await rest('PATCH', `/events/${ok.id}`, { website: value })).status, label).toBe(400)
      expect((await rest('PATCH', `/events/${ok.id}?draft=true`, { website: value })).status, label).toBe(400)
      expect((await rest('PATCH', `/events/${ok.id}?draft=true&autosave=true`, { website: value })).status, label).toBe(400)
      const bulk = await rest('PATCH', `/events?where[id][equals]=${ok.id}`, { website: value })
      expect(bulk.body?.docs ?? [], label).toHaveLength(0)
    }
    expect((await payload.count({ collection: 'events', where: { name: { equals: 'Website rest bad' } } })).totalDocs).toBe(0)
    expect((await stored(ok.id)).filter(isUnsafe)).toEqual([])
    expect((await rest('PATCH', `/events/${ok.id}`, { website: 'http://expo.example/fine' })).status).toBe(200)
  })

  it('GraphQL: refuses an unsafe website on create and edit, and stores none of them', async () => {
    const ok = await mk('Website gql ok', { website: 'https://expo.example/gql' })
    for (const value of UNSAFE) {
      const label = JSON.stringify(value)
      const created = await gql('mutation ($w: String) { createEvent(data: { name: "Website gql bad", type: other, website: $w }) { id } }', { w: value })
      expect(created.errors?.length, label).toBeGreaterThan(0)
      const edited = await gql(`mutation ($w: String) { updateEvent(id: "${ok.id}", data: { website: $w }) { id } }`, { w: value })
      expect(edited.errors?.length, label).toBeGreaterThan(0)
      const draft = await gql(`mutation ($w: String) { updateEvent(id: "${ok.id}", draft: true, data: { website: $w }) { id } }`, { w: value })
      expect(draft.errors?.length, label).toBeGreaterThan(0)
    }
    expect((await payload.count({ collection: 'events', where: { name: { equals: 'Website gql bad' } } })).totalDocs).toBe(0)
    expect((await stored(ok.id)).filter(isUnsafe)).toEqual([])
  })

  it('reads an unsafe website stored earlier as null through find, findByID, drafts, REST and GraphQL', async () => {
    const old = await mk('Website stored earlier', { website: 'https://expo.example/old' })
    for (const value of UNSAFE) {
      const label = JSON.stringify(value)
      await plant(old.id, value)
      expect((await payload.findByID({ collection: 'events', id: old.id, depth: 0 })).website, label).toBeNull()
      expect((await payload.findByID({ collection: 'events', id: old.id, depth: 0, draft: true })).website, label).toBeNull()
      const found = await payload.find({ collection: 'events', where: { id: { equals: old.id } }, depth: 0 })
      expect(found.docs[0]!.website, label).toBeNull()
      const versions = await payload.findVersions({ collection: 'events', where: { parent: { equals: old.id } }, depth: 0 })
      for (const v of versions.docs) expect((v.version as EventDoc).website, label).toBeNull()
      expect((await rest('GET', `/events/${old.id}?depth=0`)).body?.website, label).toBeNull()
      expect((await rest('GET', `/events/${old.id}?depth=0`, undefined, false)).body?.website, label).toBeNull()
      expect((await rest('GET', `/events?where[id][equals]=${old.id}&depth=0`, undefined, false)).body?.docs?.[0]?.website, label).toBeNull()
      const one = await gql(`{ Event(id: "${old.id}") { website } }`)
      expect(one.errors, label).toBeUndefined()
      expect(one.data?.Event?.website, label).toBeNull()
      const many = await gql(`{ Events(where: { id: { equals: "${old.id}" } }) { docs { website } } }`)
      expect(many.data?.Events?.docs?.[0]?.website, label).toBeNull()
    }
  })

  it('clears an unsafe website stored earlier on the next save, and duplicate checks never compare it', async () => {
    const old = await mk('Website cleared on save', { website: 'https://expo.example/clear' })
    await plant(old.id, 'javascript:alert(1)')
    const saved = await payload.update({ collection: 'events', id: old.id, data: { summary: 'Edited' } as never, ...as() })
    expect(saved.website).toBeNull()
    expect((await stored(old.id))[0]).toBeNull()
    await plant(old.id, 'javascript:alert(1)')
    const similar = await findSimilar(payload, { name: 'Completely different', website: 'javascript:alert(1)' }, {})
    expect(similar.map((s) => s.id)).not.toContain(String(old.id))
  })
})
