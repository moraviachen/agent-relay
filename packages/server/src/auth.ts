import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Constant-time bearer token check. Both sides are hashed first so the
 * comparison is always over equal-length buffers and leaks nothing via timing.
 */
export function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const candidate = header.slice('Bearer '.length).trim();
  const a = createHash('sha256').update(candidate).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}
