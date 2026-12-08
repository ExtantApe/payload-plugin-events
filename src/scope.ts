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
    if (path.includes('.')) return false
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

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** A relationship may be an id or a loaded document; both compare by id. Everything else compares as text. */
const key = (v: unknown): string | null => {
  if (v === undefined || v === null) return null
  if (typeof v === 'object' && !Array.isArray(v) && 'id' in v) return key((v as { id: unknown }).id)
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}
const keys = (v: unknown): (string | null)[] => (Array.isArray(v) ? v.map(key) : [key(v)])
const sameValue = (a: unknown, b: unknown) => JSON.stringify(keys(a)) === JSON.stringify(keys(b))

/** One field's conditions, all of which must hold. A list field matches when any of its values does, as in MongoDB. */
function matches(value: unknown, condition: unknown): boolean {
  if (!isPlain(condition) || !Object.keys(condition).length) return false
  const mine = keys(value)
  const present = mine.some((k) => k !== null)
  for (const [op, wanted] of Object.entries(condition)) {
    switch (op) {
      case 'equals':
        if (!(wanted === null ? !present : mine.includes(key(wanted)))) return false
        break
      case 'not_equals':
        if (wanted === null ? !present : mine.includes(key(wanted))) return false
        break
      case 'in': {
        if (!Array.isArray(wanted)) return false
        const list = wanted.map(key)
        if (!mine.some((k) => list.includes(k))) return false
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
