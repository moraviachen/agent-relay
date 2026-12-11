import { describe, expect, it } from 'vitest';
import { parseToken } from './parseToken';

describe('parseToken', () => {
  const token = 'Zq3x_9-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

  it('reads the token from a pairing link', () => {
    expect(parseToken(`https://my-mac.tail1234.ts.net/#token=${token}`)).toBe(token);
    expect(parseToken(`  http://127.0.0.1:8765/#token=${encodeURIComponent(token)}\n`)).toBe(token);
  });

  it('accepts a bare token', () => {
    expect(parseToken(token)).toBe(token);
  });

  it('rejects things that are not tokens', () => {
    expect(parseToken('')).toBeUndefined();
    expect(parseToken('https://example.com/')).toBeUndefined();
    expect(parseToken('https://example.com/#other=1')).toBeUndefined();
    expect(parseToken('hello world')).toBeUndefined();
    expect(parseToken('short')).toBeUndefined();
  });
});
