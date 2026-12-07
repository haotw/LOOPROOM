import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyReply, FastifyRequest } from 'fastify';

const cookieName = 'playform_session';
const lifetimeSeconds = 14 * 24 * 60 * 60;
const keyLength = 64;
const options = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const dummyHash = '00'.repeat(16) + '.' + '00'.repeat(keyLength);

export type User = { id: string; email: string; name: string };

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `${salt.toString('hex')}.${key.toString('hex')}`;
}

export async function verifyPassword(password: string, hash: string | null | undefined): Promise<boolean> {
  const [salt, key] = (hash ?? dummyHash).split('.');
  const result = await derive(password, Buffer.from(salt, 'hex'));
  return timingSafeEqual(result, Buffer.from(key, 'hex')) && Boolean(hash);
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sessionToken(request: FastifyRequest): string | undefined {
  const token = request.cookies[cookieName];
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
}

export function getUser(db: DatabaseSync, request: FastifyRequest): User | null {
  const token = sessionToken(request);
  if (!token) return null;
  const user = db.prepare(`
    SELECT users.id, users.email, users.name FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE token_hash = ? AND expires_at > ? AND revoked_at IS NULL
  `).get(tokenHash(token), new Date().toISOString());
  return (user as User | undefined) ?? null;
}

export function revokeSession(db: DatabaseSync, request: FastifyRequest): void {
  const token = sessionToken(request);
  if (token) {
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), tokenHash(token));
  }
}

export function newSession(db: DatabaseSync, request: FastifyRequest, userId: string): string {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + lifetimeSeconds * 1000).toISOString();
  revokeSession(db, request);
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(tokenHash(token), userId, expiresAt);
  return token;
}

function cookieOptions(request: FastifyRequest) {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: request.protocol === 'https' };
}

export function setSessionCookie(request: FastifyRequest, reply: FastifyReply, token: string): void {
  reply.setCookie(cookieName, token, { ...cookieOptions(request), maxAge: lifetimeSeconds });
}

export function clearSessionCookie(request: FastifyRequest, reply: FastifyReply): void {
  reply.clearCookie(cookieName, cookieOptions(request));
}
