import type { PayloadRequest, Where } from 'payload'

import { insideScope } from './access.js'

/**
 * Whether a document that isn't saved yet would be inside `scope`, the query a write rule answered. Payload applies
 * such a query to the document already there, never to what a create or an update would write, so the plugin checks
 * the result itself before anything is saved.
 *
 * A condition on a field the write doesn't change is asked of the saved document, through the database, so any query
 * Payload understands works there. A condition on a field the write sets or changes is worked out here, and only
 * `equals`, `not_equals`, `in`, `not_in` and `exists` on a top-level field are understood. Anything else on a changed
 * field (another operator, a nested path, an odd shape) counts as outside, so an answer the plugin can't read is a no.
 * A list (a field with many values) is inside `equals` or `in` only when every value is, so a caller can't add a value
 * outside their scope next to one inside it. A list or an object sent for a field that holds one plain value is outside.
 */
export async function wouldBeInside(
  req: PayloadRequest,
  collection: string,
  scope: Where,
  doc: Record<string, unknown>,
  saved?: { id: unknown; doc: Record<string, unknown> },
): Promise<boolean> {
  const changed = (root: string) => !saved || !sameValue(doc[root], saved.doc[root])
  const leaf = async (path: string, condition: unknown): Promise<boolean> => {
    const root = path.split('.')[0]!
    if (!changed(root)) return insideScope(req, collection, { [path]: condition } as Where, [saved!.id])
    if (path.includes('.') || !fitsField(req, collection, root, doc[root])) return false
    return matches(doc[root], condition)
  }
  const where = async (w: unknown, depth: number): Promise<boolean> => {
    if (depth > 20 || !isPlain(w) || !Object.keys(w).length) return false
    for (const [key, value] of Object.entries(w)) {
      if (key === 'and' || key === 'or') {
        if (!Array.isArray(value) || !value.length) return false
        const results: boolean[] = []
        for (const part of value) results.push(await where(part, depth + 1))
        if (key === 'and' ? !results.every(Boolean) : !results.some(Boolean)) return false
      } else if (!(await leaf(key, value))) return false
    }
    return true
  }
  try {
    return await where(scope, 0)
  } catch {
    return false
  }
}

/** Whether a value has the shape its field holds. Unknown fields (no config to hand) are left to `matches`. */
function fitsField(req: PayloadRequest, collection: string, name: string, value: unknown): boolean {
  const fields = (req.payload?.collections?.[collection as never] as { config?: { flattenedFields?: { name: string; type: string; hasMany?: boolean }[] } } | undefined)?.config?.flattenedFields
  const field = fields?.find((f) => f.name === name)
  if (!field || value === null || value === undefined) return true
  const relation = field.type === 'relationship' || field.type === 'upload'
  if (Array.isArray(value)) return Boolean(field.hasMany) && value.every((v) => v === null || typeof v !== 'object' || (relation && isPlain(v)))
  if (typeof value === 'object') return relation && isPlain(value)
  return true
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/**
 * A relationship may be an id, a database id object or a loaded document; all compare by id, and a polymorphic one by
 * its collection and id. Everything else compares as text.
 */
const key = (v: unknown): string | null => {
  if (v === undefined || v === null) return null
  if (typeof v !== 'object') return String(v)
  const o = v as Record<string, unknown> & { toHexString?: () => string }
  if (typeof o.toHexString === 'function') return o.toHexString()
  if (Array.isArray(v)) return JSON.stringify(v.map(key))
  if ('relationTo' in o && 'value' in o) return `${String(o.relationTo)}:${key(o.value)}`
  if ('id' in o) return key(o.id)
  return JSON.stringify(Object.keys(o).sort().map((k) => [k, key(o[k])]))
}
const keys = (v: unknown): (string | null)[] => (Array.isArray(v) ? v.map(key) : [key(v)])
const sameValue = (a: unknown, b: unknown) => JSON.stringify(keys(a)) === JSON.stringify(keys(b))

/** One field's conditions, all of which must hold. A list field matches when any of its values does, as in MongoDB. */
function matches(value: unknown, condition: unknown): boolean {
  if (!isPlain(condition) || !Object.keys(condition).length) return false
  const mine = keys(value)
  const values = mine.filter((k) => k !== null)
  const present = values.length > 0
  for (const [op, wanted] of Object.entries(condition)) {
    if (wanted === undefined) return false
    switch (op) {
      case 'equals':
        if (!(wanted === null ? !present : present && values.every((k) => k === key(wanted)))) return false
        break
      case 'not_equals':
        if (wanted === null ? !present : mine.includes(key(wanted))) return false
        break
      case 'in': {
        if (!Array.isArray(wanted)) return false
        const list = wanted.map(key)
        if (!(present ? values.every((k) => list.includes(k)) : list.includes(null))) return false
        break
      }
      case 'not_in': {
        if (!Array.isArray(wanted)) return false
        const list = wanted.map(key)
        if (mine.some((k) => list.includes(k))) return false
        break
      }
      case 'exists':
        if (wanted !== true && wanted !== false && wanted !== 'true' && wanted !== 'false') return false
        if ((wanted === true || wanted === 'true') !== present) return false
        break
      default:
        return false
    }
  }
  return true
}
