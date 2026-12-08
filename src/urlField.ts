import { ValidationError, type FieldHook, type TextField } from 'payload'

import { httpUrlMessage, safeHttpUrl, validateHttpUrl } from './url.js'

const empty = (v: unknown) => v === null || v === undefined || v === ''

/** Before validation: trims surrounding whitespace, so what's stored is what was checked. */
const trim: FieldHook = ({ value }) => (typeof value === 'string' ? value.trim() : value)

/**
 * Before saving, whatever skipped `validate` (Payload skips it on draft saves, and events keep drafts): a new value
 * that isn't a safe web address is refused. An unsafe value stored before this check isn't refused here: Payload
 * reads the old document through the read hook, which turns it into null, so the next save writes null.
 */
const guard: FieldHook = ({ value, previousValue, path, collection, req }) => {
  if (empty(value) || value === previousValue || safeHttpUrl(value) !== null) return value
  throw new ValidationError({ collection: collection?.slug, errors: [{ message: httpUrlMessage, path: (path ?? []).join('.') }], req }, req.t)
}

/** On read: only a safe web address comes back; anything else stored earlier reads as null. */
const read: FieldHook = ({ value }) => (empty(value) ? value : safeHttpUrl(value))

/** A text field that only holds an http or https web address. */
export const urlField = (name: string, extra: { admin?: TextField['admin'] } = {}): TextField => ({
  ...extra,
  name,
  type: 'text',
  validate: validateHttpUrl,
  hooks: { beforeValidate: [trim], beforeChange: [guard], afterRead: [read] },
})
