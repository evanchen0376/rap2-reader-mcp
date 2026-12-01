#!/usr/bin/env node
import { chromium, type BrowserContext } from 'playwright-core';
import { Rap2Client } from './rap2.js';
import {
  DEFAULT_PROFILE_DIR,
  extractCookieNames,
  readSessionFile,
  resolveSessionFilePath,
  sanitizeCookieHeader,
  writeSessionFile,
  type StoredAccount,
} from './session.js';

interface CliOptions {
  baseUrl?: string;
  loginUrl?: string;
  sessionFile?: string;
  browserPath?: string;
  force: boolean;
  timeoutSec: number;
  help: boolean;
}

function printHelp(): void {
  console.log(`RAP2 可见浏览器登录工具（人工完成账号密码与验证码登录后自动保存会话）

用法：
  npm run login -- --base-url <RAP2_BASE_URL> [选项]
  npx rap2-login --base-url <RAP2_BASE_URL> [选项]

选项：
  --base-url <url>      RAP2 Delos API 地址（也可通过 RAP2_BASE_URL 或已有会话读取）
  --login-url <url>     浏览器打开的登录页地址（默认使用 RAP2_LOGIN_URL 或 baseUrl）
  --session-file <path> 会话保存路径（默认 ~/.rap2-reader/session.json，或 RAP2_SESSION_FILE）
  --browser-path <path> 指定本地 Chrome/Edge 可执行文件路径（或 RAP2_BROWSER_PATH）
  --force               打开浏览器前先清除旧会话 Cookie，强制重新登录
  --timeout-sec <秒>    等待登录超时时间，默认 300 秒
  -h, --help            显示帮助信息

示例：
  npm run login -- --base-url http://rap2.1000ku.cn:38080
  npm run login -- --base-url http://rap2.1000ku.cn:38080 --login-url http://rap2.1000ku.cn:38080 --force`);
}

function readNextArg(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) {
    throw new Error(`参数 ${flag} 缺少值`);
  }
  return value;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    force: false,
    timeoutSec: 300,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--') continue;
    if (raw === '-h' || raw === '--help') {
      opts.help = true;
      continue;
    }
    if (raw === '--force') {
      opts.force = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;
    const getVal = () => (inlineValue !== undefined ? inlineValue : readNextArg(argv, i++, flag));

    switch (flag) {
      case '--base-url':
        opts.baseUrl = getVal();
        break;
      case '--login-url':
        opts.loginUrl = getVal();
        break;
      case '--session-file':
        opts.sessionFile = getVal();
        break;
      case '--browser-path':
        opts.browserPath = getVal();
        break;
      case '--timeout-sec': {
        const parsed = Number(getVal());
        if (!Number.isFinite(parsed) || parsed < 10) {
          throw new Error('--timeout-sec 必须是 >= 10 的数字');
        }
        opts.timeoutSec = Math.floor(parsed);
        break;
      }
      default:
        throw new Error(`未知参数：${raw}（使用 --help 查看用法）`);
    }
  }

  return opts;
}

function validateHttpUrl(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} 不是合法 URL：${raw}`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error(`${label} 必须是无账号信息的 http(s) 地址`);
  }
  return raw.replace(/\/+$/, '');
}

async function launchVisibleBrowser(browserPath?: string): Promise<BrowserContext> {
  const baseLaunchOptions = {
    headless: false,
    viewport: { width: 1280, height: 860 },
  };

  if (browserPath?.trim()) {
    return chromium.launchPersistentContext(DEFAULT_PROFILE_DIR, {
      ...baseLaunchOptions,
      executablePath: browserPath.trim(),
    });
  }

  const attempts: Array<{ label: string; options: { channel?: string } }> = [
    { label: 'Google Chrome', options: { channel: 'chrome' } },
    { label: 'Microsoft Edge', options: { channel: 'msedge' } },
    { label: 'Chromium', options: {} },
  ];

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      return await chromium.launchPersistentContext(DEFAULT_PROFILE_DIR, {
        ...baseLaunchOptions,
        ...attempt.options,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message.split('\n')[0] : String(error);
      errors.push(`${attempt.label}: ${msg}`);
    }
  }

  throw new Error(
    `未能启动本地浏览器（已尝试 Chrome / Edge / Chromium）。请安装 Google Chrome，或通过 --browser-path 指定可执行文件路径。\n详细信息：\n- ${errors.join('\n- ')}`,
  );
}

function toStoredAccount(account: Record<string, unknown> | undefined): StoredAccount | undefined {
  if (!account) return undefined;
  const result: StoredAccount = {};
  if (typeof account.id === 'number') result.id = account.id;
  if (typeof account.fullname === 'string' && account.fullname) result.fullname = account.fullname;
  if (typeof account.email === 'string' && account.email) result.email = account.email;
  return Object.keys(result).length > 0 ? result : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const sessionFile = opts.sessionFile?.trim()
    ? opts.sessionFile.trim()
    : resolveSessionFilePath();
  const existing = readSessionFile(sessionFile);

  const rawBaseUrl = opts.baseUrl?.trim() || process.env.RAP2_BASE_URL?.trim() || existing?.baseUrl || '';
  if (!rawBaseUrl) {
    throw new Error('缺少 RAP2_BASE_URL。请通过 --base-url 或环境变量 RAP2_BASE_URL 指定（使用 --help 查看示例）。');
  }
  const baseUrl = validateHttpUrl(rawBaseUrl, 'RAP2_BASE_URL');

  const rawLoginUrl = opts.loginUrl?.trim()
    || process.env.RAP2_LOGIN_URL?.trim()
    || existing?.loginUrl
    || baseUrl;
  const loginUrl = validateHttpUrl(rawLoginUrl, 'RAP2_LOGIN_URL');
  const browserPath = opts.browserPath?.trim() || process.env.RAP2_BROWSER_PATH?.trim();

  console.log(`正在打开浏览器登录 RAP2...`);
  console.log(`- API 地址：${baseUrl}`);
  console.log(`- 登录页面：${loginUrl}`);
  console.log(`- 会话保存：${sessionFile}`);

  const context = await launchVisibleBrowser(browserPath);
  let closed = false;
  let completed = false;

  context.on('close', () => {
    closed = true;
  });

  const cleanupAndExit = async (signal: string) => {
    if (!closed) {
      closed = true;
      await context.close().catch(() => {});
    }
    console.error(`\n收到 ${signal}，已取消登录。`);
    process.exit(1);
  };

  process.once('SIGINT', () => {
    void cleanupAndExit('SIGINT');
  });
  process.once('SIGTERM', () => {
    void cleanupAndExit('SIGTERM');
  });

  try {
    if (opts.force) {
      await context.clearCookies();
    }

    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded' }).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`打开初始页面提示：${msg}。你仍可在浏览器地址栏手动输入公司 RAP2 登录地址。`);
    });

    console.log('\n请在弹出的浏览器窗口中完成账号、密码与验证码登录。');
    console.log('（若登录页与 API 地址不同，可直接在浏览器地址栏跳转到前端登录页；登录成功后窗口将自动关闭）\n');

    const deadline = Date.now() + opts.timeoutSec * 1000;
    let lastCheckedCookie = '';
    let lastCheckAt = 0;

    while (!closed && Date.now() < deadline) {
      const cookies = await context.cookies([baseUrl]).catch(() => []);
      const cookieHeader = sanitizeCookieHeader(
        cookies.map((c) => `${c.name}=${c.value}`).join('; '),
      );

      const now = Date.now();
      const shouldVerify = Boolean(cookieHeader)
        && (cookieHeader !== lastCheckedCookie || now - lastCheckAt >= 2_000);

      if (shouldVerify) {
        lastCheckedCookie = cookieHeader;
        lastCheckAt = now;
        const verifier = new Rap2Client({
          baseUrl,
          cookie: cookieHeader,
          timeoutMs: 8_000,
        });
        const check = await verifier.checkAuthStatus();
        if (check.authenticated) {
          const account = toStoredAccount(check.account);
          writeSessionFile(sessionFile, {
            baseUrl,
            loginUrl,
            cookie: cookieHeader,
            updatedAt: new Date().toISOString(),
            ...(account ? { account } : {}),
          });
          completed = true;
          const userLabel = account?.fullname || account?.email || (account?.id ? `ID ${account.id}` : '当前用户');
          console.log(`登录验证成功！账号：${userLabel}`);
          console.log(`已保存 Cookie 键：${extractCookieNames(cookieHeader).join(', ')}`);
          console.log(`会话已写入：${sessionFile}`);
          console.log('现在可以直接在 MCP 客户端继续使用（无需重启客户端）。');
          break;
        }
      }

      await sleep(1_000);
    }

    if (!completed) {
      if (closed) {
        throw new Error('浏览器已关闭，尚未检测到有效登录会话。');
      }
      throw new Error(`等待登录超时（${opts.timeoutSec} 秒），请重新执行登录命令。`);
    }
  } finally {
    if (!closed) {
      await context.close().catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error(`RAP2 登录失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
