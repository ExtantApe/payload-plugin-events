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
