/**
 * Accepts what a person might scan or paste while pairing:
 *  - a pairing link: https://my-mac.ts.net/#token=abc...
 *  - the bare token: abc...
 * Returns the token, or undefined if the text is neither.
 */
export function parseToken(input: string): string | undefined {
  const text = input.trim();
  if (!text) return undefined;

  const hashIndex = text.indexOf('#');
  if (hashIndex >= 0) {
    const token = new URLSearchParams(text.slice(hashIndex + 1)).get('token');
    return token?.trim() || undefined;
  }
  if (/^https?:\/\//i.test(text)) return undefined; // a link without a token

  // Tokens are base64url (43 chars by default); allow custom ones but not prose.
  return /^[\w-]{16,}$/.test(text) ? text : undefined;
}
