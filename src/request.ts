import { isolateObjectProperty, type PayloadRequest } from 'payload'

/**
 * A request for one of the plugin's own nested reads or writes. It shares the caller's user, headers, locale and
 * transaction, and has its own `context`: a copy of the caller's, plus `context`.
 *
 * Payload runs the documents of a bulk operation in parallel on one request, and merges a nested call's `context` into
 * the request it's given and leaves it there. A mark set on the caller's request, even one put back afterwards, could
 * be seen by a sibling document or cleared under it, so the plugin never writes to the caller's `context`.
 */
export function childReq(req: PayloadRequest, context: Record<string, unknown> = {}): PayloadRequest {
  const child = isolateObjectProperty(req, ['context'])
  child.context = { ...req.context, ...context }
  return child
}

/**
 * The requests the plugin made for its own writes, kept in the plugin's own memory. Nothing in `req.context` can claim
 * this, and a request is only in here if the plugin made it: a nested call made from a hook gets a request of its own,
 * which isn't.
 */
const pluginOwn = new WeakSet<PayloadRequest>()
/** Requests for saves that shouldn't redo a recurring event's dates. Same rules: only the plugin sets it. */
const noSync = new WeakSet<PayloadRequest>()

/**
 * A request for one of the plugin's own writes: `childReq`, marked as the plugin's (and, with `skipSync`, as a save
 * that doesn't redo dates). Passed explicitly, never inherited. The mark lets the write set fields only Events sets and
 * skip `protectDate`; it doesn't skip the scope checks, which still apply to the request's user.
 */
export function pluginReq(req: PayloadRequest, opts: { skipSync?: boolean } = {}): PayloadRequest {
  const child = childReq(req)
  pluginOwn.add(child)
  if (opts.skipSync) noSync.add(child)
  return child
}

/** A request for a save that doesn't redo a recurring event's dates, and isn't otherwise the plugin's. */
export function noSyncReq(req: PayloadRequest): PayloadRequest {
  const child = childReq(req)
  noSync.add(child)
  return child
}

export const isPluginReq = (req: PayloadRequest | undefined | null) => Boolean(req && pluginOwn.has(req))
export const isNoSyncReq = (req: PayloadRequest | undefined | null) => Boolean(req && noSync.has(req))
