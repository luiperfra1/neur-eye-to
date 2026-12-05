import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Store } from './database';
import { AppError, type User } from '../shared/domain';

export const credentials = z
  .object({
    username: z
      .string()
      .trim()
      .min(3)
      .max(40)
      .regex(/^[a-zA-Z0-9._-]+$/),
    password: z.string().min(12).max(128),
    name: z.string().trim().min(2).max(70).optional(),
  })
  .strict();
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
function verifyPassword(password: string, hash: string) {
  const [salt, expected] = hash.split(':');
  if (!salt || !expected) return false;
  const computed = scryptSync(password, salt, 64);
  const bytes = Buffer.from(expected, 'hex');
  return computed.length === bytes.length && timingSafeEqual(computed, bytes);
}
export const SESSION_COOKIE = 'neur_eye_tos_session';
const MAX_FAILURE_ENTRIES = 10_000;
/** Normalizes PUBLIC_BASE_PATH ("/ocupacional", "/ocupacional/") to the cookie Path ("/ocupacional"). */
export function cookiePath(basePath = '/') {
  const trimmed = basePath.trim().replace(/\/+$/, '');
  if (!trimmed) return '/';
  if (!/^\/([A-Za-z0-9._-]+\/?)+$/.test(trimmed))
    throw new Error('PUBLIC_BASE_PATH debe ser una ruta como /ocupacional/');
  return trimmed;
}
export class Auth {
  private failures = new Map<string, { count: number; reset: number }>();
  constructor(
    private store: Store,
    private secure: boolean,
    private path = '/',
  ) {}
  bootstrap(input: z.infer<typeof credentials>) {
    return this.store.transaction(() => {
      if (this.store.userCount()) throw new AppError(409, 'El acceso ya está configurado.');
      if (!input.name) throw new AppError(400, 'Indica el nombre de la terapeuta.');
      const id = randomUUID();
      this.store.db
        .prepare('INSERT INTO users VALUES (?,?,?,?)')
        .run(id, input.username.toLowerCase(), input.name, hashPassword(input.password));
      this.store.audit(id, 'auth.created', id);
    });
  }
  login(input: z.infer<typeof credentials>, ip: string, res: Response): User {
    const now = Date.now();
    for (const [key, record] of this.failures) if (record.reset < now) this.failures.delete(key);
    const key = ip;
    const record = this.failures.get(key) ?? { count: 0, reset: now + 15 * 60000 };
    if (record.count >= 8) throw new AppError(429, 'Demasiados intentos. Espera 15 minutos.');
    const row = this.store.db
      .prepare('SELECT * FROM users WHERE username=?')
      .get(input.username.toLowerCase());
    // Perform the same expensive operation for unknown users.
    const fallback = '00000000000000000000000000000000:' + '0'.repeat(128);
    if (!verifyPassword(input.password, row ? String(row.hash) : fallback) || !row) {
      record.count++;
      if (!this.failures.has(key) && this.failures.size >= MAX_FAILURE_ENTRIES) {
        const oldest = this.failures.keys().next().value;
        if (oldest !== undefined) this.failures.delete(oldest);
      }
      this.failures.set(key, record);
      throw new AppError(401, 'Usuario o contraseña incorrectos.');
    }
    this.failures.delete(key);
    const token = randomBytes(32).toString('hex');
    this.store.db.prepare('DELETE FROM auth_sessions WHERE expires<?').run(now);
    this.store.db
      .prepare('INSERT INTO auth_sessions VALUES (?,?,?)')
      .run(hashToken(token), String(row.id), now + 12 * 3600000);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: this.secure,
      maxAge: 12 * 3600000,
      path: this.path,
    });
    this.store.audit(String(row.id), 'auth.login', String(row.id));
    return this.store.publicUser(row);
  }
  token(req: Pick<IncomingMessage, 'headers'>) {
    return (
      req.headers.cookie
        ?.split(';')
        .map((c) => c.trim())
        .find((c) => c.startsWith(`${SESSION_COOKIE}=`))
        ?.split('=')[1] ?? ''
    );
  }
  private userByHash(hash: string): User | null {
    const row = this.store.db
      .prepare(
        'SELECT u.* FROM users u JOIN auth_sessions s ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?',
      )
      .get(hash, Date.now());
    return row ? this.store.publicUser(row) : null;
  }
  /** Reusable by HTTP and WebSocket upgrade: returns the session hash only for a live session. */
  sessionHash(req: Pick<IncomingMessage, 'headers'>): string | null {
    const token = this.token(req);
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const hash = hashToken(token);
    return this.userByHash(hash) ? hash : null;
  }
  sessionActive(hash: string) {
    return this.userByHash(hash) !== null;
  }
  user(req: Pick<IncomingMessage, 'headers'>): User | null {
    const hash = this.sessionHash(req);
    return hash ? this.userByHash(hash) : null;
  }
  require = (req: Request, res: Response, next: NextFunction) => {
    const user = this.user(req);
    if (!user) return next(new AppError(401, 'Inicia sesión para continuar.'));
    res.locals.user = user;
    next();
  };
  logout(req: Request, res: Response) {
    this.store.db
      .prepare('DELETE FROM auth_sessions WHERE token_hash=?')
      .run(hashToken(this.token(req)));
    res.clearCookie(SESSION_COOKIE, {
      path: this.path,
      httpOnly: true,
      sameSite: 'strict',
      secure: this.secure,
    });
  }
}
