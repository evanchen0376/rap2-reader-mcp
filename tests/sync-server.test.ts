import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Rap2Client } from '../src/rap2.ts';
import { createCookieProvider } from '../src/session.ts';
import { startSyncServer } from '../src/sync-server.ts';

const fakeJson = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

test('sync server validates origin, verifies RAP2 auth, persists session, and hot-reloads Rap2Client', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rap2-sync-'));
  const sessionFile = path.join(tmpDir, 'session.json');

  const rap2Fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const cookie = (init?.headers as Record<string, string>)?.Cookie ?? '';
    if (url.endsWith('/account/info')) {
      if (cookie.includes('koa.sid=valid-sid')) {
        return fakeJson({ data: { id: 88, fullname: '王五', email: 'wangwu@example.com' } });
      }
      return fakeJson({ isOk: false, errMsg: 'need login' }, 401);
    }
    if (url.includes('/repository/list')) {
      if (cookie.includes('koa.sid=valid-sid')) {
        return fakeJson({ data: [{ id: 1, name: 'hr-api' }] });
      }
      return fakeJson({ errMsg: 'unauthorized' }, 401);
    }
    return fakeJson({}, 404);
  };

  const handle = await startSyncServer({
    baseUrl: 'http://rap2.example.com:38080',
    loginUrl: 'http://rap2.example.com',
    sessionFile,
    port: 0,
    fetcher: rap2Fetcher,
  });

  try {
    const syncBase = `http://127.0.0.1:${handle.port}`;
    const provider = createCookieProvider({
      sessionFile,
      expectedBaseUrl: 'http://rap2.example.com:38080',
    });
    const client = new Rap2Client({
      baseUrl: 'http://rap2.example.com:38080',
      getCookie: () => provider.getCookie(),
      fetcher: rap2Fetcher,
    });

    // 1. Rejects ordinary web origins (403).
    const evilRes = await fetch(`${syncBase}/sync`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cookie: 'koa.sid=valid-sid' }),
    });
    assert.equal(evilRes.status, 403);

    // 2. Rejects mismatched baseUrl origin (400).
    const mismatchRes = await fetch(`${syncBase}/sync`, {
      method: 'POST',
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnop',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        baseUrl: 'http://other-rap2.example.com:38080',
        cookie: 'koa.sid=valid-sid',
      }),
    });
    assert.equal(mismatchRes.status, 400);

    // 3. Rejects expired cookie without overwriting session file (401).
    const expiredRes = await fetch(`${syncBase}/sync`, {
      method: 'POST',
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnop',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        baseUrl: 'http://rap2.example.com:38080',
        cookie: 'koa.sid=expired-sid',
      }),
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(provider.getCookie(), '');

    // 4. Accepts chrome-extension origin and valid cookie, persists 0600 session, and hot-reloads client.
    const okRes = await fetch(`${syncBase}/sync`, {
      method: 'POST',
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnop',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        baseUrl: 'http://rap2.example.com:38080',
        loginUrl: 'http://rap2.example.com',
        cookie: '_ga=GA1.1.1; koa.sid=valid-sid; koa.sid.sig=sig-ok',
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');
    const okBody = (await okRes.json()) as Record<string, any>;
    assert.equal(okBody.ok, true);
    assert.equal(okBody.account.fullname, '王五');
    assert.deepEqual(okBody.cookieNames, ['koa.sid', 'koa.sid.sig']);
    assert.equal(JSON.stringify(okBody).includes('valid-sid'), false);

    assert.equal(statSync(sessionFile).mode & 0o777, 0o600);

    // 5. Health endpoint exposes status without raw cookie values.
    const healthRes = await fetch(`${syncBase}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as Record<string, any>;
    assert.equal(healthBody.source, 'session-file');
    assert.deepEqual(healthBody.cookieNames, ['koa.sid', 'koa.sid.sig']);
    assert.equal(JSON.stringify(healthBody).includes('valid-sid'), false);

    // 6. Existing Rap2Client picks up the newly synced session automatically.
    const repos = await client.listRepositories();
    assert.deepEqual(repos.repositories, [{ id: 1, name: 'hr-api' }]);
  } finally {
    await handle.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
