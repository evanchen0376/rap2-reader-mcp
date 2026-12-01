#!/usr/bin/env node
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Rap2Client } from './rap2.js';
import {
  createCookieProvider,
  extractCookieNames,
  resolveSessionFilePath,
  sanitizeCookieHeader,
  writeSessionFile,
  type StoredAccount,
} from './session.js';

export const DEFAULT_SYNC_HOST = '127.0.0.1';
export const DEFAULT_SYNC_PORT = 38991;
const MAX_BODY_BYTES = 64 * 1024;

export interface SyncServerOptions {
  baseUrl: string;
  loginUrl?: string;
  sessionFile: string;
  fallbackCookie?: string;
  host?: string;
  port?: number;
  ignoreAddressInUse?: boolean;
  unref?: boolean;
  fetcher?: typeof fetch;
  onLog?: (message: string) => void;
}

export interface SyncServerHandle {
  server: http.Server | null;
  port: number;
  alreadyRunning: boolean;
  close(): Promise<void>;
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return origin.startsWith('chrome-extension://');
}

function applyCorsHeaders(res: ServerResponse, origin: string | undefined): void {
  if (origin && origin.startsWith('chrome-extension://')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Vary', 'Origin');
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown, origin?: string): void {
  applyCorsHeaders(res, origin);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(`${JSON.stringify(payload)}\n`);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(Object.assign(new Error('请求体超过 64 KiB 限制'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        reject(Object.assign(new Error('请求体不能为空'), { statusCode: 400 }));
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(Object.assign(new Error('请求体必须是 JSON 对象'), { statusCode: 400 }));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
      }
    });

    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function toStoredAccount(account: Record<string, unknown> | undefined): StoredAccount | undefined {
  if (!account) return undefined;
  const result: StoredAccount = {};
  if (typeof account.id === 'number') result.id = account.id;
  if (typeof account.fullname === 'string' && account.fullname) result.fullname = account.fullname;
  if (typeof account.email === 'string' && account.email) result.email = account.email;
  return Object.keys(result).length > 0 ? result : undefined;
}

export async function startSyncServer({
  baseUrl,
  loginUrl = '',
  sessionFile,
  fallbackCookie = '',
  host = DEFAULT_SYNC_HOST,
  port = DEFAULT_SYNC_PORT,
  ignoreAddressInUse = false,
  unref = false,
  fetcher = fetch,
  onLog,
}: SyncServerOptions): Promise<SyncServerHandle> {
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, '');
  const normalizedLoginUrl = loginUrl.trim().replace(/\/+$/, '');
  const cookieProvider = createCookieProvider({
    sessionFile,
    fallbackCookie,
    expectedBaseUrl: normalizedBaseUrl,
  });

  // Validate baseUrl upfront using Rap2Client's URL constraints.
  new Rap2Client({ baseUrl: normalizedBaseUrl, fetcher });

  const server = http.createServer(async (req, res) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    try {
      if (!isAllowedOrigin(origin)) {
        sendJson(res, 403, { ok: false, error: '不允许的请求来源（仅允许本地扩展访问）' });
        return;
      }

      const reqUrl = new URL(req.url ?? '/', `http://${host}:${port}`);
      const pathname = reqUrl.pathname;

      if (req.method === 'OPTIONS' && (pathname === '/health' || pathname === '/sync')) {
        applyCorsHeaders(res, origin);
        res.statusCode = 204;
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/health') {
        const status = cookieProvider.getStatus();
        const verify = reqUrl.searchParams.get('verify') === '1';
        let extra: Record<string, unknown> = {};
        if (verify) {
          const checker = new Rap2Client({
            baseUrl: normalizedBaseUrl,
            getCookie: () => cookieProvider.getCookie(),
            timeoutMs: 8_000,
            fetcher,
          });
          const check = await checker.checkAuthStatus();
          extra = {
            authenticated: check.authenticated,
            authMessage: check.message,
            ...(check.account ? { account: check.account } : {}),
          };
        }

        sendJson(
          res,
          200,
          {
            ok: true,
            baseUrl: normalizedBaseUrl,
            ...(normalizedLoginUrl ? { loginUrl: normalizedLoginUrl } : {}),
            sessionFile: status.sessionFile,
            source: status.source,
            updatedAt: status.updatedAt ?? null,
            cookieNames: status.cookieNames,
            account: status.account ?? null,
            ...extra,
          },
          origin,
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/sync') {
        const contentType = req.headers['content-type'] ?? '';
        if (!contentType.toLowerCase().includes('application/json')) {
          sendJson(res, 400, { ok: false, error: 'Content-Type 必须为 application/json' }, origin);
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          const statusCode =
            typeof error === 'object' && error !== null && 'statusCode' in error
              ? Number((error as { statusCode?: number }).statusCode) || 400
              : 400;
          sendJson(
            res,
            statusCode,
            { ok: false, error: error instanceof Error ? error.message : '请求解析失败' },
            origin,
          );
          return;
        }

        const incomingBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
        if (incomingBaseUrl && !sameOrigin(incomingBaseUrl, normalizedBaseUrl)) {
          sendJson(
            res,
            400,
            { ok: false, error: `目标 API 地址不匹配：期望同源于 ${normalizedBaseUrl}` },
            origin,
          );
          return;
        }

        const rawCookie = typeof body.cookie === 'string' ? body.cookie : '';
        const cleanCookie = sanitizeCookieHeader(rawCookie);
        if (!cleanCookie) {
          sendJson(res, 400, { ok: false, error: '未收到有效的 RAP2 会话 Cookie' }, origin);
          return;
        }

        const verifier = new Rap2Client({
          baseUrl: normalizedBaseUrl,
          cookie: cleanCookie,
          timeoutMs: 8_000,
          fetcher,
        });
        const auth = await verifier.checkAuthStatus();
        if (!auth.authenticated) {
          sendJson(res, 401, { ok: false, error: auth.message }, origin);
          return;
        }

        const incomingLoginUrl = typeof body.loginUrl === 'string' ? body.loginUrl.trim().replace(/\/+$/, '') : '';
        const resolvedLoginUrl = incomingLoginUrl || normalizedLoginUrl || undefined;
        const updatedAt = new Date().toISOString();
        const account = toStoredAccount(auth.account);

        writeSessionFile(sessionFile, {
          baseUrl: normalizedBaseUrl,
          ...(resolvedLoginUrl ? { loginUrl: resolvedLoginUrl } : {}),
          cookie: cleanCookie,
          updatedAt,
          ...(account ? { account } : {}),
        });

        const cookieNames = extractCookieNames(cleanCookie);
        onLog?.(`已从本地扩展同步 RAP2 会话（Cookie 键：${cookieNames.join(', ')}）`);

        sendJson(
          res,
          200,
          {
            ok: true,
            account: account ?? null,
            cookieNames,
            updatedAt,
            sessionFile,
          },
          origin,
        );
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' }, origin);
    } catch (error) {
      if (!res.headersSent) {
        sendJson(
          res,
          500,
          { ok: false, error: error instanceof Error ? error.message : '内部处理异常' },
          isAllowedOrigin(origin) ? origin : undefined,
        );
      }
    }
  });

  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' && ignoreAddressInUse) {
        onLog?.(`RAP2 本地同步端口 ${host}:${port} 已被另一个实例占用，继续复用已有会话文件 ${sessionFile}`);
        resolve({
          server: null,
          port,
          alreadyRunning: true,
          close: async () => {},
        });
        return;
      }
      reject(error);
    };

    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      if (unref) server.unref();
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        server,
        port: actualPort,
        alreadyRunning: false,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

const isDirectEntry =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const baseUrl = process.env.RAP2_BASE_URL?.trim() || 'http://rap2.1000ku.cn:38080';
  const loginUrl = process.env.RAP2_LOGIN_URL?.trim() || 'http://rap2.1000ku.cn';
  const sessionFile = resolveSessionFilePath();
  const parsedPort = Number(process.env.RAP2_SYNC_PORT || DEFAULT_SYNC_PORT);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : DEFAULT_SYNC_PORT;

  startSyncServer({
    baseUrl,
    loginUrl,
    sessionFile,
    port,
    ignoreAddressInUse: false,
    unref: false,
    onLog: (msg) => console.log(msg),
  })
    .then((handle) => {
      console.log(`RAP2 会话同步服务已启动：http://${DEFAULT_SYNC_HOST}:${handle.port}`);
      console.log(`- API 地址：${baseUrl}`);
      console.log(`- 登录页面：${loginUrl}`);
      console.log(`- 会话文件：${sessionFile}`);
      console.log('现在可以在 Chrome 点击“RAP2 MCP Session Sync”扩展一键同步登录态（Ctrl+C 退出）。');
    })
    .catch((error) => {
      console.error(`启动 RAP2 会话同步服务失败：${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}
