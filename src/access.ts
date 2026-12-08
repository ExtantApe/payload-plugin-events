import type { Access, PayloadRequest, Where } from 'payload'

/**
 * The default write rule (since 2026-11-11): the signed-in user belongs to the admin collection (`admin.user` in the
 * Payload config). Accounts from any other auth collection, nobody signed in, and a config with no admin collection
 * to compare with are all refused.
 */
export const adminUsersOnly: Access = ({ req }) => {
  const collection = (req.user as { collection?: unknown } | null | undefined)?.collection
  const adminCollection = req.payload?.config?.admin?.user
  return typeof adminCollection === 'string' && adminCollection !== '' && collection === adminCollection
}

const OPERATORS = new Set(['equals', 'contains', 'not_equals', 'in', 'all', 'not_in', 'exists', 'greater_than', 'greater_than_equal', 'less_than', 'less_than_equal', 'like', 'not_like', 'within', 'intersects', 'near'])
const plainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}
/**
 * Whether every part of a query limits something. Payload and MongoDB read an empty query, an empty `and` or `or`, and
 * an empty condition on a field as matching everything, so none of them counts (2026-12-08). Each field's condition
 * must use Payload's own operators, with a real value: MongoDB reads `undefined` as `null`, and `null` or an empty
 * string would grant every event with no site (`equals`), or every event (`like: ''`, `contains: ''`). Values the
 * database can't compare (a list or object for `equals`, say) are refused here, not left to fail as a 500. The host's
 * explicit "any value" forms stay: `not_equals: ''` or `null`, `not_in: [null]`, and `exists`.
 */
const blank = (v: unknown) => v === undefined || v === null || v === ''
const scalar = (v: unknown) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || v instanceof Date
const usable = (op: string, value: unknown) => {
  if (value === undefined) return false
  switch (op) {
    case 'not_equals':
      return value === null || scalar(value)
    case 'not_in':
      return Array.isArray(value) && value.every((x) => x === null || scalar(x))
    case 'in':
    case 'all':
      return Array.isArray(value) && value.every((x) => !blank(x) && scalar(x))
    case 'exists':
      return value === true || value === false || value === 'true' || value === 'false'
    case 'near':
    case 'within':
    case 'intersects':
      return !blank(value)
    default:
      // equals, contains, like, not_like and the comparisons: one real value.
      return !blank(value) && scalar(value)
  }
}
function limits(w: unknown, depth: number): boolean {
  if (depth > 20 || !plainObject(w) || !Object.keys(w).length) return false
  return Object.entries(w).every(([k, v]) =>
    k === 'and' || k === 'or'
      ? Array.isArray(v) && v.length > 0 && v.every((part) => limits(part, depth + 1))
      : plainObject(v) && Object.keys(v).length > 0 && Object.entries(v).every(([op, value]) => OPERATORS.has(op) && usable(op, value)),
  )
}

/** A query Payload can apply that limits what it matches. Anything that would match every event is not one. */
export const asWhere = (v: unknown): Where | null => (limits(v, 0) ? (v as Where) : null)

/**
 * What a write rule's answer allows: `true` (everything), a query (only events inside it), or `null` (nothing).
 * Only an exact `true` or a real query counts; any other answer, a thrown or rejected error included, is nothing.
 */
export async function writeScope(rule: Access, args: Parameters<Access>[0]): Promise<true | Where | null> {
  try {
    const answer = await rule(args)
    return answer === true ? true : asWhere(answer)
  } catch {
    return null
  }
}

/** The write rule as handed to Payload: `true`, a real query, or `false`. Never a truthy stand-in, never a throw. */
export const strictWrite =
  (rule: Access): Access =>
  async (args) =>
    (await writeScope(rule, args)) ?? false


/**
 * Whether every event in `ids` is inside `scope`. Missing events count as outside, so the answer never says which
 * ones exist. Drafts count. A failed lookup is a no.
 */
export async function insideScope(req: PayloadRequest, collection: string, scope: true | Where, ids: unknown[]): Promise<boolean> {
  const wanted = [...new Set(ids.filter((id) => id !== undefined && id !== null).map(String))].filter(Boolean)
  if (!wanted.length) return true
  try {
    const where: Where = scope === true ? { id: { in: wanted } } : { and: [{ id: { in: wanted } }, scope] }
    const { docs } = await req.payload.find({ collection: collection as never, where, limit: 0, depth: 0, pagination: false, draft: true, overrideAccess: true, req })
    return new Set(docs.map((d) => String((d as { id: unknown }).id))).size === wanted.length
  } catch {
    return false
  }
}

/**
 * Two saves of the same records at the same moment: MongoDB aborts one transaction with a write conflict and keeps
 * none of its writes. It's answered as a conflict (409) the person can retry, never a 500.
 */
export function isWriteConflict(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false
  const e = error as { code?: unknown; codeName?: unknown; errorLabels?: unknown; cause?: unknown }
  if (e.code === 112 || e.codeName === 'WriteConflict') return true
  if (Array.isArray(e.errorLabels) && e.errorLabels.includes('TransientTransactionError')) return true
  return isWriteConflict(e.cause, depth + 1)
}
