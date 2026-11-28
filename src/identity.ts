import { createHash } from 'node:crypto';

/**
 * Derive a stable, non-reversible identity for a caller. The raw key / user id never leaves the
 * process: Flagsmith (and our stats) only ever see this hash.
 *
 * Priority: OpenAI `user` field > X-User-Id header > bearer API key. A user therefore sticks to one
 * variant for as long as their id (or key) doesn't change.
 */
export function callerIdentity(
  req: { headers: Headers; body?: { user?: unknown } },
  salt: string,
): string | null {
  const user = typeof req.body?.user === 'string' && req.body.user ? `u:${req.body.user}` : null;
  const header = req.headers.get('x-user-id');
  const bearer = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
  const raw = user ?? (header ? `u:${header}` : null) ?? (bearer ? `k:${bearer}` : null);
  return raw ? hashIdentity(raw, salt) : null;
}

export function hashIdentity(raw: string, salt: string): string {
  return 'id_' + createHash('sha256').update(`${salt}\0${raw}`).digest('hex').slice(0, 32);
}
