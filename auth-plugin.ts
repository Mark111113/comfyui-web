import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import type { Plugin } from 'vite';

const USERS_FILE = path.resolve(process.cwd(), process.env.USERS_FILE || 'users.private.json');
const SESSION_COOKIE = 'comfyui_web_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CAPTCHA_TTL_MS = 5 * 60 * 1000;
const CAPTCHA_LENGTH = 5;
const PASSWORD_MIN_LENGTH = 8;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_BLOCK_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const INITIAL_ADMIN_USERNAME = 'admin';
const INITIAL_ADMIN_PASSWORD = process.env.INITIAL_ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
const CAPTCHA_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

type UserRole = 'admin' | 'user';

type SafeUser = {
  id: string;
  name: string;
  role: UserRole;
  enabled: boolean;
  mustChangePassword: boolean;
};

type StoredUser = SafeUser & {
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  password: {
    salt: string;
    hash: string;
  };
};

type UserStore = {
  version: number;
  passwordPolicy: {
    minLength: number;
  };
  users: StoredUser[];
};

type SessionRecord = {
  userId: string;
  expiresAt: number;
};

type CaptchaRecord = {
  answer: string;
  expiresAt: number;
};

type RateLimitRecord = {
  count: number;
  firstFailedAt: number;
  blockedUntil: number;
};

const sessions = new Map<string, SessionRecord>();
const captchas = new Map<string, CaptchaRecord>();
const loginFailures = new Map<string, RateLimitRecord>();

class HttpError extends Error {
  status: number;
  extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function randomId(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('hex');
}

function sendJson(res: any, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function handleError(res: any, error: unknown, fallback = 'Internal server error') {
  if (error instanceof HttpError) {
    return sendJson(res, error.status, { error: error.message, ...error.extra });
  }
  console.error(error);
  return sendJson(res, 500, { error: fallback });
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = value;
  }
  return out;
}

function getPathname(req: any): string {
  return String(req.url || '').split('?')[0];
}

function buildCookie(req: any, sid: string, maxAgeMs: number) {
  const isSecure = String(req.headers['x-forwarded-proto'] || '').includes('https');
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(sid)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    isSecure ? 'Secure' : '',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`
  ].filter(Boolean).join('; ');
}

function clearCookie(req: any) {
  const isSecure = String(req.headers['x-forwarded-proto'] || '').includes('https');
  return [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    isSecure ? 'Secure' : '',
    'Max-Age=0'
  ].filter(Boolean).join('; ');
}

function hashPassword(password: string, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, Buffer.from(salt, 'hex'), 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password: string, user: StoredUser): boolean {
  const derived = crypto.scryptSync(password, Buffer.from(user.password.salt, 'hex'), 64).toString('hex');
  const a = Buffer.from(derived, 'hex');
  const b = Buffer.from(user.password.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createDefaultStore(): UserStore {
  const timestamp = nowIso();
  const password = hashPassword(INITIAL_ADMIN_PASSWORD);
  console.warn(`[auth] Created default admin account "${INITIAL_ADMIN_USERNAME}". Initial password: ${INITIAL_ADMIN_PASSWORD}`);
  console.warn('[auth] Change this password immediately after first login.');
  return {
    version: 1,
    passwordPolicy: {
      minLength: PASSWORD_MIN_LENGTH
    },
    users: [
      {
        id: INITIAL_ADMIN_USERNAME,
        name: 'Administrator',
        role: 'admin',
        enabled: true,
        mustChangePassword: true,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastLoginAt: null,
        password
      }
    ]
  };
}

function normalizeStoredUser(candidate: any, timestamp: string): { user: StoredUser; changed: boolean } {
  if (!candidate || typeof candidate !== 'object') {
    throw new HttpError(500, 'Invalid user store format');
  }

  const passwordSource = candidate.password && typeof candidate.password === 'object'
    ? candidate.password
    : { salt: candidate.salt, hash: candidate.passwordHash };
  if (!passwordSource?.salt || !passwordSource?.hash) {
    throw new HttpError(500, `User "${String(candidate.id || '')}" is missing password metadata`);
  }

  const user: StoredUser = {
    id: String(candidate.id || ''),
    name: String(candidate.name || candidate.id || ''),
    role: candidate.role === 'admin' ? 'admin' : 'user',
    enabled: candidate.enabled !== false,
    mustChangePassword: Boolean(candidate.mustChangePassword),
    createdAt: typeof candidate.createdAt === 'string' ? candidate.createdAt : timestamp,
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : timestamp,
    lastLoginAt: typeof candidate.lastLoginAt === 'string' ? candidate.lastLoginAt : null,
    password: {
      salt: String(passwordSource.salt),
      hash: String(passwordSource.hash)
    }
  };

  if (!user.id) {
    throw new HttpError(500, 'User store contains a user without an id');
  }

  const changed =
    candidate.enabled === undefined ||
    candidate.mustChangePassword === undefined ||
    candidate.createdAt === undefined ||
    candidate.updatedAt === undefined ||
    candidate.password === undefined ||
    candidate.salt !== undefined ||
    candidate.passwordHash !== undefined;

  return { user, changed };
}

function normalizeStore(parsed: any): { store: UserStore; changed: boolean } {
  const timestamp = nowIso();
  const users = Array.isArray(parsed?.users) ? parsed.users : [];
  let changed = parsed?.version !== 1 || parsed?.passwordPolicy?.minLength !== PASSWORD_MIN_LENGTH;

  const normalizedUsers = users.map((entry) => {
    const normalized = normalizeStoredUser(entry, timestamp);
    changed = changed || normalized.changed;
    return normalized.user;
  });

  const store: UserStore = {
    version: 1,
    passwordPolicy: {
      minLength: PASSWORD_MIN_LENGTH
    },
    users: normalizedUsers
  };

  if (store.users.length === 0) {
    return { store: createDefaultStore(), changed: true };
  }

  return { store, changed };
}

function saveUserStore(store: UserStore) {
  fs.writeFileSync(USERS_FILE, `${JSON.stringify(store, null, 2)}\n`, 'utf-8');
}

function loadUserStore(): UserStore {
  if (!fs.existsSync(USERS_FILE)) {
    const initialStore = createDefaultStore();
    saveUserStore(initialStore);
    return initialStore;
  }

  const raw = fs.readFileSync(USERS_FILE, 'utf-8');
  const parsed = JSON.parse(raw);
  const normalized = normalizeStore(parsed);
  if (normalized.changed) {
    saveUserStore(normalized.store);
  }
  return normalized.store;
}

function toSafeUser(user: StoredUser): SafeUser {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    enabled: user.enabled,
    mustChangePassword: user.mustChangePassword
  };
}

function toManagedUser(user: StoredUser) {
  return {
    ...toSafeUser(user),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    lastLoginAt: user.lastLoginAt
  };
}

function cleanupExpiredSessions() {
  const currentTime = Date.now();
  for (const [sid, session] of sessions.entries()) {
    if (session.expiresAt < currentTime) {
      sessions.delete(sid);
    }
  }
}

function removeSessionsForUser(userId: string) {
  for (const [sid, session] of sessions.entries()) {
    if (session.userId === userId) {
      sessions.delete(sid);
    }
  }
}

function getSession(req: any): null | { sid: string; user: StoredUser; expiresAt: number } {
  cleanupExpiredSessions();
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies[SESSION_COOKIE];
  if (!sid) return null;

  const session = sessions.get(sid);
  if (!session) return null;

  const store = loadUserStore();
  const user = store.users.find((candidate) => candidate.id === session.userId);
  if (!user || !user.enabled) {
    sessions.delete(sid);
    return null;
  }

  return { sid, user, expiresAt: session.expiresAt };
}

function refreshSession(req: any, res: any, session: { sid: string; user: StoredUser }) {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(session.sid, { userId: session.user.id, expiresAt });
  res.setHeader('Set-Cookie', buildCookie(req, session.sid, SESSION_TTL_MS));
}

function requireSession(
  req: any,
  res: any,
  options: { admin?: boolean; allowPasswordChangeOnly?: boolean } = {}
) {
  const session = getSession(req);
  if (!session) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return null;
  }

  if (!options.allowPasswordChangeOnly && session.user.mustChangePassword) {
    sendJson(res, 403, {
      error: '首次登录后请先修改密码',
      code: 'PASSWORD_CHANGE_REQUIRED'
    });
    return null;
  }

  if (options.admin && session.user.role !== 'admin') {
    sendJson(res, 403, { error: '需要管理员权限' });
    return null;
  }

  refreshSession(req, res, session);
  return session;
}

function validatePassword(password: unknown) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    throw new HttpError(400, `密码长度至少 ${PASSWORD_MIN_LENGTH} 位`);
  }
}

function validateUserId(userId: unknown) {
  const value = String(userId || '').trim();
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(value)) {
    throw new HttpError(400, '用户名需为 3-32 位，仅允许字母、数字、点、下划线和短横线');
  }
  return value;
}

function validateName(name: unknown) {
  const value = String(name || '').trim();
  if (!value) {
    throw new HttpError(400, '姓名不能为空');
  }
  return value;
}

function cleanupCaptchas() {
  const currentTime = Date.now();
  for (const [captchaId, captcha] of captchas.entries()) {
    if (captcha.expiresAt < currentTime) {
      captchas.delete(captchaId);
    }
  }
}

function randomInt(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function createCaptchaText() {
  return Array.from({ length: CAPTCHA_LENGTH }, () => {
    const index = randomInt(0, CAPTCHA_ALPHABET.length - 1);
    return CAPTCHA_ALPHABET[index];
  }).join('');
}

function createCaptchaSvg(text: string) {
  const chars = text.split('').map((char, index) => {
    const x = 22 + index * 24;
    const y = 34 + randomInt(-5, 5);
    const rotate = randomInt(-18, 18);
    const color = ['#dbeafe', '#bfdbfe', '#93c5fd'][index % 3];
    return `<text x="${x}" y="${y}" fill="${color}" font-size="24" font-family="monospace" font-weight="700" transform="rotate(${rotate} ${x} ${y})">${char}</text>`;
  }).join('');

  const lines = Array.from({ length: 4 }, () => {
    const x1 = randomInt(0, 140);
    const y1 = randomInt(6, 44);
    const x2 = randomInt(0, 140);
    const y2 = randomInt(6, 44);
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="rgba(96,165,250,0.35)" stroke-width="1.5" />`;
  }).join('');

  const dots = Array.from({ length: 18 }, () => {
    const x = randomInt(4, 136);
    const y = randomInt(4, 44);
    return `<circle cx="${x}" cy="${y}" r="1" fill="rgba(148,163,184,0.45)" />`;
  }).join('');

  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="140" height="50" viewBox="0 0 140 50">',
    '<rect width="140" height="50" rx="8" fill="#111827" />',
    '<rect x="1" y="1" width="138" height="48" rx="7" fill="none" stroke="rgba(59,130,246,0.25)" />',
    lines,
    dots,
    chars,
    '</svg>'
  ].join('');
}

function createCaptchaChallenge() {
  cleanupCaptchas();
  const answer = createCaptchaText();
  const captchaId = randomId(16);
  captchas.set(captchaId, {
    answer,
    expiresAt: Date.now() + CAPTCHA_TTL_MS
  });

  return {
    captchaId,
    svg: createCaptchaSvg(answer),
    expiresInMs: CAPTCHA_TTL_MS
  };
}

function consumeCaptcha(captchaId: unknown, captchaText: unknown) {
  cleanupCaptchas();
  const id = String(captchaId || '');
  const record = captchas.get(id);
  if (!record) {
    return false;
  }
  captchas.delete(id);
  return record.answer === String(captchaText || '').trim().toUpperCase();
}

function getRateLimitKey(req: any, username: string) {
  const forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const remoteAddress = String(req.socket?.remoteAddress || '').trim();
  const source = forwardedFor || remoteAddress || 'local';
  return `${source}:${username.toLowerCase()}`;
}

function cleanupRateLimits() {
  const currentTime = Date.now();
  for (const [key, record] of loginFailures.entries()) {
    const expired = record.blockedUntil < currentTime && currentTime - record.firstFailedAt > RATE_LIMIT_WINDOW_MS;
    if (expired) {
      loginFailures.delete(key);
    }
  }
}

function getRateLimitState(key: string) {
  cleanupRateLimits();
  const record = loginFailures.get(key);
  if (!record) return null;

  const currentTime = Date.now();
  if (record.blockedUntil > currentTime) {
    return {
      retryAfterSeconds: Math.ceil((record.blockedUntil - currentTime) / 1000)
    };
  }

  if (currentTime - record.firstFailedAt > RATE_LIMIT_WINDOW_MS) {
    loginFailures.delete(key);
    return null;
  }

  return null;
}

function recordLoginFailure(key: string) {
  cleanupRateLimits();
  const currentTime = Date.now();
  const existing = loginFailures.get(key);
  const withinWindow = existing && currentTime - existing.firstFailedAt <= RATE_LIMIT_WINDOW_MS;
  const count = withinWindow ? existing.count + 1 : 1;
  const firstFailedAt = withinWindow ? existing.firstFailedAt : currentTime;
  const blockedUntil = count >= RATE_LIMIT_MAX_ATTEMPTS ? currentTime + RATE_LIMIT_BLOCK_MS : 0;

  loginFailures.set(key, {
    count,
    firstFailedAt,
    blockedUntil
  });

  return blockedUntil > currentTime
    ? Math.ceil((blockedUntil - currentTime) / 1000)
    : undefined;
}

function clearLoginFailures(key: string) {
  loginFailures.delete(key);
}

function countEnabledAdmins(store: UserStore) {
  return store.users.filter((user) => user.role === 'admin' && user.enabled).length;
}

function sortUsers(users: StoredUser[]) {
  return [...users].sort((left, right) => {
    if (left.role !== right.role) {
      return left.role === 'admin' ? -1 : 1;
    }
    return left.id.localeCompare(right.id);
  });
}

export function authPlugin(): Plugin {
  return {
    name: 'comfyui-auth',
    configureServer(server) {
      loadUserStore();
      server.middlewares.use(express.json());

      server.middlewares.use((req: any, res: any, next: any) => {
        const pathname = getPathname(req);

        if (req.method === 'GET' && pathname === '/auth/captcha') {
          return sendJson(res, 200, createCaptchaChallenge());
        }

        if (req.method === 'POST' && pathname === '/auth/login') {
          try {
            const { username, password, captchaId, captchaText } = req.body || {};
            const normalizedUsername = String(username || '').trim();
            const rateLimitKey = getRateLimitKey(req, normalizedUsername || 'anonymous');
            const rateLimitState = getRateLimitState(rateLimitKey);

            if (rateLimitState) {
              return sendJson(res, 429, {
                error: '登录尝试过多，请稍后再试',
                retryAfterSeconds: rateLimitState.retryAfterSeconds
              });
            }

            if (!consumeCaptcha(captchaId, captchaText)) {
              const retryAfterSeconds = recordLoginFailure(rateLimitKey);
              return sendJson(res, retryAfterSeconds ? 429 : 400, {
                error: '验证码错误或已过期',
                retryAfterSeconds
              });
            }

            const store = loadUserStore();
            const user = store.users.find((candidate) => candidate.id === normalizedUsername);
            if (!user || typeof password !== 'string' || !verifyPassword(password, user)) {
              const retryAfterSeconds = recordLoginFailure(rateLimitKey);
              return sendJson(res, retryAfterSeconds ? 429 : 401, {
                error: '用户名或密码错误',
                retryAfterSeconds
              });
            }

            if (!user.enabled) {
              const retryAfterSeconds = recordLoginFailure(rateLimitKey);
              return sendJson(res, retryAfterSeconds ? 429 : 403, {
                error: '账号已被禁用',
                retryAfterSeconds
              });
            }

            clearLoginFailures(rateLimitKey);
            user.lastLoginAt = nowIso();
            user.updatedAt = user.lastLoginAt;
            saveUserStore(store);

            const sid = randomId(32);
            sessions.set(sid, {
              userId: user.id,
              expiresAt: Date.now() + SESSION_TTL_MS
            });
            res.setHeader('Set-Cookie', buildCookie(req, sid, SESSION_TTL_MS));
            return sendJson(res, 200, { ok: true, user: toSafeUser(user) });
          } catch (error) {
            return handleError(res, error, 'login failed');
          }
        }

        if (req.method === 'GET' && pathname === '/auth/me') {
          const session = getSession(req);
          if (!session) {
            return sendJson(res, 401, { authenticated: false });
          }
          refreshSession(req, res, session);
          return sendJson(res, 200, { authenticated: true, user: toSafeUser(session.user) });
        }

        if (req.method === 'POST' && pathname === '/auth/logout') {
          const session = getSession(req);
          if (session?.sid) {
            sessions.delete(session.sid);
          }
          res.setHeader('Set-Cookie', clearCookie(req));
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'POST' && pathname === '/auth/change-password') {
          try {
            const session = requireSession(req, res, { allowPasswordChangeOnly: true });
            if (!session) return;

            const { currentPassword, newPassword } = req.body || {};
            if (typeof currentPassword !== 'string') {
              throw new HttpError(400, '当前密码不能为空');
            }
            validatePassword(newPassword);
            if (currentPassword === newPassword) {
              throw new HttpError(400, '新密码不能与当前密码相同');
            }

            const store = loadUserStore();
            const user = store.users.find((candidate) => candidate.id === session.user.id);
            if (!user) {
              throw new HttpError(404, '用户不存在');
            }
            if (!verifyPassword(currentPassword, user)) {
              throw new HttpError(400, '当前密码不正确');
            }

            user.password = hashPassword(newPassword);
            user.mustChangePassword = false;
            user.updatedAt = nowIso();
            saveUserStore(store);
            refreshSession(req, res, { sid: session.sid, user });
            return sendJson(res, 200, { ok: true, user: toSafeUser(user) });
          } catch (error) {
            return handleError(res, error, 'change password failed');
          }
        }

        if (req.method === 'GET' && pathname === '/auth/users') {
          const session = requireSession(req, res, { admin: true });
          if (!session) return;

          const store = loadUserStore();
          return sendJson(res, 200, {
            users: sortUsers(store.users).map((user) => toManagedUser(user))
          });
        }

        if (req.method === 'POST' && pathname === '/auth/users') {
          try {
            const session = requireSession(req, res, { admin: true });
            if (!session) return;

            const { id, name, role, password } = req.body || {};
            const userId = validateUserId(id);
            const displayName = validateName(name);
            validatePassword(password);
            const userRole: UserRole = role === 'admin' ? 'admin' : 'user';

            const store = loadUserStore();
            if (store.users.some((candidate) => candidate.id === userId)) {
              throw new HttpError(409, '用户名已存在');
            }

            const timestamp = nowIso();
            const newUser: StoredUser = {
              id: userId,
              name: displayName,
              role: userRole,
              enabled: true,
              mustChangePassword: true,
              createdAt: timestamp,
              updatedAt: timestamp,
              lastLoginAt: null,
              password: hashPassword(password)
            };

            store.users.push(newUser);
            saveUserStore(store);
            return sendJson(res, 201, { ok: true, user: toManagedUser(newUser) });
          } catch (error) {
            return handleError(res, error, 'create user failed');
          }
        }

        const enableMatch = pathname.match(/^\/auth\/users\/([^/]+)$/);
        if (enableMatch && req.method === 'PATCH') {
          try {
            const session = requireSession(req, res, { admin: true });
            if (!session) return;

            const targetUserId = decodeURIComponent(enableMatch[1]);
            const { enabled } = req.body || {};
            if (typeof enabled !== 'boolean') {
              throw new HttpError(400, 'enabled 必须是布尔值');
            }

            const store = loadUserStore();
            const user = store.users.find((candidate) => candidate.id === targetUserId);
            if (!user) {
              throw new HttpError(404, '用户不存在');
            }
            if (user.id === session.user.id && !enabled) {
              throw new HttpError(400, '不能禁用当前登录账户');
            }
            if (user.role === 'admin' && !enabled && countEnabledAdmins(store) <= 1) {
              throw new HttpError(400, '至少保留一个启用的管理员账户');
            }

            user.enabled = enabled;
            user.updatedAt = nowIso();
            saveUserStore(store);

            if (!enabled) {
              removeSessionsForUser(user.id);
            }

            return sendJson(res, 200, { ok: true, user: toManagedUser(user) });
          } catch (error) {
            return handleError(res, error, 'update user failed');
          }
        }

        const resetMatch = pathname.match(/^\/auth\/users\/([^/]+)\/reset-password$/);
        if (resetMatch && req.method === 'POST') {
          try {
            const session = requireSession(req, res, { admin: true });
            if (!session) return;

            const targetUserId = decodeURIComponent(resetMatch[1]);
            const { password } = req.body || {};
            validatePassword(password);

            const store = loadUserStore();
            const user = store.users.find((candidate) => candidate.id === targetUserId);
            if (!user) {
              throw new HttpError(404, '用户不存在');
            }

            user.password = hashPassword(password);
            user.mustChangePassword = true;
            user.updatedAt = nowIso();
            saveUserStore(store);
            removeSessionsForUser(user.id);

            return sendJson(res, 200, { ok: true, user: toManagedUser(user) });
          } catch (error) {
            return handleError(res, error, 'reset password failed');
          }
        }

        if (pathname.startsWith('/api') || pathname.startsWith('/server-files')) {
          const session = requireSession(req, res);
          if (!session) return;
        }

        next();
      });
    }
  };
}
