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

/** A query Payload can apply: a plain object with at least one key. An empty one would match every event, so it's not one. */
export const asWhere = (v: unknown): Where | null => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const proto = Object.getPrototypeOf(v)
  return (proto === Object.prototype || proto === null) && Object.keys(v).length > 0 ? (v as Where) : null
}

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
