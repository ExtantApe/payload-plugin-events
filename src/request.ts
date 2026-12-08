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

/** A request for one of the plugin's own writes: `childReq`, marked as the plugin's. Passed explicitly, never inherited. */
export function pluginReq(req: PayloadRequest, context: Record<string, unknown> = {}): PayloadRequest {
  const child = childReq(req, context)
  pluginOwn.add(child)
  return child
}

export const isPluginReq = (req: PayloadRequest | undefined | null) => Boolean(req && pluginOwn.has(req))
