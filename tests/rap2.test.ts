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
