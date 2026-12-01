import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createCookieProvider,
  extractCookieNames,
  readSessionFile,
  sanitizeCookieHeader,
  writeSessionFile,
} from '../src/session.ts';

test('sanitizeCookieHeader drops analytics cookies and keeps auth cookies', () => {
  const cleaned = sanitizeCookieHeader(
    '_ga=GA1.1.1; _ga_XYZ=GS2.1; _gid=123; koa.sid=old; koa.sid.sig=sig1; koa.sid=new',
  );
  assert.equal(cleaned, 'koa.sid.sig=sig1; koa.sid=new');
  assert.deepEqual(extractCookieNames(cleaned), ['koa.sid.sig', 'koa.sid']);
});

test('writeSessionFile persists with 0600 permissions and readSessionFile loads it', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rap2-session-'));
  try {
    const file = path.join(tmpDir, 'nested', 'session.json');
    writeSessionFile(file, {
      baseUrl: 'http://rap2.example.com:38080',
      cookie: '_ga=123; koa.sid=abc; koa.sid.sig=def',
      updatedAt: '2026-12-01T00:00:00.000Z',
      account: { id: 1, fullname: '测试用户' },
    });

    const mode = statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);

    const loaded = readSessionFile(file);
    assert.ok(loaded);
    assert.equal(loaded.cookie, 'koa.sid=abc; koa.sid.sig=def');
    assert.equal(loaded.account?.fullname, '测试用户');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createCookieProvider hot-reloads session file and overrides fallback env cookie', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rap2-provider-'));
  try {
    const file = path.join(tmpDir, 'session.json');
    const provider = createCookieProvider({
      sessionFile: file,
      fallbackCookie: '_ga=1; koa.sid=env-sid',
      expectedBaseUrl: 'http://rap2.example.com:38080/api',
    });

    assert.equal(provider.getCookie(), 'koa.sid=env-sid');
    assert.equal(provider.getStatus().source, 'env');
    assert.deepEqual(provider.getStatus().cookieNames, ['koa.sid']);

    writeSessionFile(file, {
      baseUrl: 'http://rap2.example.com:38080',
      cookie: 'koa.sid=file-sid-1; koa.sid.sig=sig1',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    assert.equal(provider.getCookie(), 'koa.sid=file-sid-1; koa.sid.sig=sig1');
    assert.equal(provider.getStatus().source, 'session-file');
    assert.deepEqual(provider.getStatus().cookieNames, ['koa.sid', 'koa.sid.sig']);

    // Wait briefly so mtimeMs advances even on coarse filesystems.
    await new Promise((resolve) => setTimeout(resolve, 25));

    writeSessionFile(file, {
      baseUrl: 'http://rap2.example.com:38080',
      cookie: 'koa.sid=file-sid-2; koa.sid.sig=sig2',
      updatedAt: '2026-12-01T00:01:00.000Z',
    });

    assert.equal(provider.getCookie(), 'koa.sid=file-sid-2; koa.sid.sig=sig2');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createCookieProvider ignores session file from a different origin', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rap2-origin-'));
  try {
    const file = path.join(tmpDir, 'session.json');
    writeSessionFile(file, {
      baseUrl: 'http://other-host:38080',
      cookie: 'koa.sid=other-sid',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    const provider = createCookieProvider({
      sessionFile: file,
      fallbackCookie: 'koa.sid=env-sid',
      expectedBaseUrl: 'http://rap2.example.com:38080',
    });

    assert.equal(provider.getCookie(), 'koa.sid=env-sid');
    assert.equal(provider.getStatus().source, 'env');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
