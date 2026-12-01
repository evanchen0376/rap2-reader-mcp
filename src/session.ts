import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SESSION_DIR = path.join(os.homedir(), '.rap2-reader');
export const DEFAULT_SESSION_FILE = path.join(DEFAULT_SESSION_DIR, 'session.json');
export const DEFAULT_PROFILE_DIR = path.join(DEFAULT_SESSION_DIR, 'chrome-profile');

export interface StoredAccount {
  id?: number;
  fullname?: string;
  email?: string;
}

export interface StoredSession {
  baseUrl: string;
  loginUrl?: string;
  cookie: string;
  updatedAt: string;
  account?: StoredAccount;
}

export interface CookieStatus {
  source: 'session-file' | 'env' | 'none';
  sessionFile: string;
  updatedAt?: string;
  baseUrl?: string;
  cookieNames: string[];
  account?: StoredAccount;
}

export interface CookieProvider {
  getCookie(): string;
  getStatus(): CookieStatus;
}

const ANALYTICS_COOKIE_PATTERNS: readonly RegExp[] = [
  /^_ga$/i,
  /^_ga_/i,
  /^_gid$/i,
  /^_gat$/i,
  /^Hm_/i,
  /^_ym_/i,
];

function isAnalyticsCookie(name: string): boolean {
  return ANALYTICS_COOKIE_PATTERNS.some((pattern) => pattern.test(name));
}

export function resolveSessionFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.RAP2_SESSION_FILE?.trim();
  return custom ? path.resolve(custom) : DEFAULT_SESSION_FILE;
}

export function sanitizeCookieHeader(rawCookie: string): string {
  if (!rawCookie.trim()) return '';
  const ordered = new Map<string, string>();
  for (const part of rawCookie.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!name || isAnalyticsCookie(name)) continue;
    // Re-insert so the latest value and its position win on duplicates.
    if (ordered.has(name)) ordered.delete(name);
    ordered.set(name, `${name}=${value}`);
  }
  return Array.from(ordered.values()).join('; ');
}

export function extractCookieNames(cookieHeader: string): string[] {
  const sanitized = sanitizeCookieHeader(cookieHeader);
  if (!sanitized) return [];
  return sanitized.split(';').map((part) => {
    const idx = part.indexOf('=');
    return (idx > 0 ? part.slice(0, idx) : part).trim();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAccount(value: unknown): StoredAccount | undefined {
  if (!isRecord(value)) return undefined;
  const account: StoredAccount = {};
  if (typeof value.id === 'number') account.id = value.id;
  if (typeof value.fullname === 'string' && value.fullname) account.fullname = value.fullname;
  if (typeof value.email === 'string' && value.email) account.email = value.email;
  return Object.keys(account).length > 0 ? account : undefined;
}

export function readSessionFile(filePath: string): StoredSession | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || typeof parsed.cookie !== 'string') return null;
  const cookie = sanitizeCookieHeader(parsed.cookie);
  if (!cookie) return null;

  const baseUrl = typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim() : '';
  const loginUrl = typeof parsed.loginUrl === 'string' && parsed.loginUrl.trim()
    ? parsed.loginUrl.trim()
    : undefined;
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '';
  const account = parseAccount(parsed.account);

  return {
    baseUrl,
    ...(loginUrl ? { loginUrl } : {}),
    cookie,
    updatedAt,
    ...(account ? { account } : {}),
  };
}

export function writeSessionFile(filePath: string, session: StoredSession): void {
  const cleanCookie = sanitizeCookieHeader(session.cookie);
  if (!cleanCookie) {
    throw new Error('无法写入空会话：未提取到有效的登录 Cookie');
  }

  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const payload: StoredSession = {
    baseUrl: session.baseUrl.trim(),
    ...(session.loginUrl?.trim() ? { loginUrl: session.loginUrl.trim() } : {}),
    cookie: cleanCookie,
    updatedAt: session.updatedAt || new Date().toISOString(),
    ...(session.account ? { account: session.account } : {}),
  };

  const tempFile = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tempFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tempFile, 0o600);
    renameSync(tempFile, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    try {
      unlinkSync(tempFile);
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
}

function sameOrigin(a: string, b: string): boolean {
  if (!a || !b) return true;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
  }
}

export interface CookieProviderOptions {
  sessionFile: string;
  fallbackCookie?: string;
  expectedBaseUrl?: string;
}

export function createCookieProvider({
  sessionFile,
  fallbackCookie = '',
  expectedBaseUrl = '',
}: CookieProviderOptions): CookieProvider {
  const cleanFallback = sanitizeCookieHeader(fallbackCookie);
  const normalizedExpected = expectedBaseUrl.trim();

  let cachedMtimeMs = -1;
  let cachedSize = -1;
  let cachedSession: StoredSession | null = null;

  function loadSessionIfChanged(): StoredSession | null {
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(sessionFile);
    } catch {
      cachedMtimeMs = -1;
      cachedSize = -1;
      cachedSession = null;
      return null;
    }

    if (stats.mtimeMs !== cachedMtimeMs || stats.size !== cachedSize) {
      cachedMtimeMs = stats.mtimeMs;
      cachedSize = stats.size;
      cachedSession = readSessionFile(sessionFile);
    }

    if (cachedSession && !sameOrigin(normalizedExpected, cachedSession.baseUrl)) {
      return null;
    }
    return cachedSession;
  }

  return {
    getCookie(): string {
      const session = loadSessionIfChanged();
      if (session?.cookie) return session.cookie;
      return cleanFallback;
    },
    getStatus(): CookieStatus {
      const session = loadSessionIfChanged();
      if (session?.cookie) {
        return {
          source: 'session-file',
          sessionFile,
          updatedAt: session.updatedAt || undefined,
          baseUrl: session.baseUrl || undefined,
          cookieNames: extractCookieNames(session.cookie),
          ...(session.account ? { account: session.account } : {}),
        };
      }
      if (cleanFallback) {
        return {
          source: 'env',
          sessionFile,
          cookieNames: extractCookieNames(cleanFallback),
        };
      }
      return {
        source: 'none',
        sessionFile,
        cookieNames: [],
      };
    },
  };
}
