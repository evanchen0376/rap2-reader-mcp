import assert from 'node:assert/strict';
import test from 'node:test';
import { Rap2Client } from '../src/rap2.ts';

const fake = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

test('repository URL and cookie are passed with GET only', async () => {
  let captured: { url: string; init: RequestInit } | undefined;
  const client = new Rap2Client({
    baseUrl: 'https://rap2.example.com/api', cookie: 'rap2:sess=abc; rap2:sess.sig=xyz',
    fetcher: async (input, init) => {
      captured = { url: String(input), init: init ?? {} };
      return fake({ data: [{ id: 7, name: 'team', token: 'SHOULD_NOT_SHOW' }] });
    },
  });
  const result = await client.listRepositories('team', 2, 10);
  assert.equal(captured?.url, 'https://rap2.example.com/api/repository/list?name=team&cursor=2&limit=10');
  assert.equal(captured?.init.method, 'GET');
  assert.equal((captured?.init.headers as Record<string, string>).Cookie, 'rap2:sess=abc; rap2:sess.sig=xyz');
  assert.equal(captured?.init.redirect, 'error');
  assert.deepEqual(result.repositories, [{ id: 7, name: 'team' }]);
});

test('search filters both URL and method and hides extra fields', async () => {
  const client = new Rap2Client({
    baseUrl: 'http://localhost:38080', cookie: 'x=y',
    fetcher: async () => fake({ data: [
      { id: 1, name: 'user', url: '/v1/login', method: 'POST', secret: 'ignore' },
      { id: 2, name: 'logout', url: '/v1/logout', method: 'GET' },
    ] }),
  });
  const result = await client.searchInterfaces(10, 'login', 'POST');
  assert.equal(result.matchedCount, 1);
  assert.deepEqual(result.interfaces, [{ id: 1, name: 'user', url: '/v1/login', method: 'POST' }]);
});

test('business error is propagated', async () => {
  const client = new Rap2Client({
    baseUrl: 'http://localhost:38080', cookie: 'x=y',
    fetcher: async () => fake({ isOk: false, errMsg: '没有权限' }),
  });
  await assert.rejects(() => client.getInterface(5), /没有权限/);
});

test('full nested request / response trees are preserved', async () => {
  const client = new Rap2Client({
    baseUrl: 'http://localhost:38080', cookie: 'x=y',
    fetcher: async () => fake({ data: {
      id: 5, name: 'login', method: 'POST', url: '/login',
      requestProperties: [{ name: 'user', type: 'Object', children: [{ name: 'name', type: 'String' }] }],
      responseProperties: [{ name: 'code', type: 'Number' }],
      token: 'SHOULD_NOT_SHOW',
    } }),
  });
  const result = await client.getInterface(5);
  assert.equal((result.requestProperties as any[])[0].children[0].name, 'name');
  assert.equal(result.token, undefined);
});

test('dynamic cookie provider picks up refreshed session without recreating client', async () => {
  let currentCookie = 'koa.sid=old; koa.sid.sig=s1';
  const seenCookies: string[] = [];
  const client = new Rap2Client({
    baseUrl: 'http://localhost:38080',
    getCookie: () => currentCookie,
    loginHint: '请执行 npm run login',
    fetcher: async (_input, init) => {
      const cookie = (init?.headers as Record<string, string>).Cookie;
      seenCookies.push(cookie);
      if (cookie.includes('koa.sid=old')) return fake({ errMsg: 'expired' }, 401);
      return fake({ data: [] });
    },
  });

  await assert.rejects(() => client.listRepositories(), /请执行 npm run login/);
  currentCookie = '_ga=GA1.1.123; koa.sid=new; koa.sid.sig=s2';
  const res = await client.listRepositories();
  assert.deepEqual(res.repositories, []);
  assert.deepEqual(seenCookies, ['koa.sid=old; koa.sid.sig=s1', 'koa.sid=new; koa.sid.sig=s2']);
});

test('missing cookie throws actionable login hint', async () => {
  const client = new Rap2Client({
    baseUrl: 'http://localhost:38080',
    loginHint: '请先登录',
  });
  await assert.rejects(() => client.listRepositories(), /缺少有效的 RAP2 登录会话[\s\S]*请先登录/);
});

test('checkAuthStatus handles missing, valid, and expired sessions', async () => {
  const emptyClient = new Rap2Client({
    baseUrl: 'http://localhost:38080',
    loginHint: '请登录',
  });
  const emptyStatus = await emptyClient.checkAuthStatus();
  assert.equal(emptyStatus.authenticated, false);
  assert.match(emptyStatus.message, /请登录/);

  let authed = true;
  const client = new Rap2Client({
    baseUrl: 'http://localhost:38080',
    cookie: 'koa.sid=abc',
    loginHint: '请重新登录',
    fetcher: async () => (
      authed
        ? fake({ data: { id: 12, fullname: '张三', email: 'zhangsan@example.com' } })
        : fake({ isOk: false, errMsg: 'not login' }, 401)
    ),
  });

  const valid = await client.checkAuthStatus();
  assert.equal(valid.authenticated, true);
  assert.deepEqual(valid.account, { id: 12, fullname: '张三', email: 'zhangsan@example.com' });

  authed = false;
  const expired = await client.checkAuthStatus();
  assert.equal(expired.authenticated, false);
  assert.match(expired.message, /请重新登录/);
});
