// The web-address check, with no Payload import, so client components can use it too.

// C0 and C1 control characters and DEL. Browsers drop some of these silently, so a link holding one isn't what it looks like.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

// Format characters, the combining grapheme joiner, and the full Unicode tag block.
const INVISIBLE = /[\p{Cf}\u034f\u{e0000}-\u{e007f}]/u

// In the host part only: anything a browser drops or rewrites but another parser reads literally, so the two name different
// hosts. That is percent-encoding, `;` and quote or brace characters, characters Unicode marks default-ignorable (variation
// selectors, Hangul fillers and the like), ideographic dots, the division and fraction slashes, the braille blank, U+0338 and more slash look-alikes. The same list is checked again after NFKC normalization, which
// turns fullwidth and small forms and the Greek question mark into the ASCII characters a browser would use.
const HOST_UNSAFE = /[%;'"`{}|^<>]|[\p{Default_Ignorable_Code_Point}\u2800\u0338\u3002\uff0e\uff61\u2215\u2044\u2216\u2571\u29f5\u29f8]/u

/**
 * The link if it is a plain web address: `http://` or `https://` (any case), a host, and no user name or
 * password. Surrounding whitespace is trimmed. Anything else, including other schemes and `//host`, is null.
 */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  // Check before trimming, which would remove a BOM at either end.
  if (value.includes('\\') || INVISIBLE.test(value)) return null
  const s = value.trim()
  if (!s || CONTROL.test(s) || !/^https?:\/\/[^/]/i.test(s)) return null
  // Anything before an `@` in the host part is sign-in details, even when empty.
  const authority = s.slice(s.indexOf('//') + 2).split(/[/?#]/)[0] ?? ''
  if (authority.includes('@') || HOST_UNSAFE.test(authority) || HOST_UNSAFE.test(authority.normalize('NFKC'))) return null
  let url: URL
  try {
    url = new URL(s)
  } catch {
    return null
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !url.hostname) return null
  return s
}

export const httpUrlMessage = 'Use a web address that starts with https:// or http://, with no user name or password in it.'

/** Field validation: empty (whitespace only counts as empty, as the field trims it), or a safe web address. */
export const validateHttpUrl = (value: unknown): true | string =>
  value === null || value === undefined || (typeof value === 'string' && value.trim() === '') || safeHttpUrl(value) !== null ? true : httpUrlMessage
