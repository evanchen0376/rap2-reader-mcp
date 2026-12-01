import { sanitizeCookieHeader } from './session.js';

/** RAP2 Delos read-only HTTP client. No arbitrary URLs or methods are exposed. */
export type JSONObject = Record<string, unknown>;

export function isObject(value: unknown): value is JSONObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asObjects(value: unknown): JSONObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

export function pick(obj: JSONObject, keys: readonly string[]): JSONObject {
  return Object.fromEntries(
    keys.filter((key) => obj[key] !== undefined).map((key) => [key, obj[key]])
  );
}

export interface Rap2Options {
  baseUrl: string;
  cookie?: string;
  getCookie?: () => string | Promise<string>;
  loginHint?: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

export interface AuthCheckResult {
  authenticated: boolean;
  account?: JSONObject;
  message: string;
}

const AUTH_ERROR_PATTERN = /登录|未登录|过期|无权限|认证|session|unauthorized|login/i;

export class Rap2Client {
  private readonly baseUrl: URL;
  private readonly staticCookie: string;
  private readonly getCookieFn?: () => string | Promise<string>;
  private readonly loginHint: string;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor({
    baseUrl,
    cookie = '',
    getCookie,
    loginHint = '',
    timeoutMs = 15_000,
    fetcher = fetch,
  }: Rap2Options) {
    if (!baseUrl.trim()) throw new Error('缺少 RAP2_BASE_URL');
    const url = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('RAP2_BASE_URL 必须是无账号、查询参数的 http(s) 后端根地址');
    }
    this.baseUrl = url;
    this.staticCookie = sanitizeCookieHeader(cookie);
    this.getCookieFn = getCookie;
    this.loginHint = loginHint.trim();
    this.timeoutMs = timeoutMs;
    this.fetcher = fetcher;
  }

  private withLoginHint(message: string): string {
    return this.loginHint ? `${message}\n${this.loginHint}` : message;
  }

  private async resolveCookie(): Promise<string> {
    if (this.getCookieFn) {
      const dynamicCookie = sanitizeCookieHeader(String((await this.getCookieFn()) ?? ''));
      if (dynamicCookie) return dynamicCookie;
    }
    return this.staticCookie;
  }

  private buildUrl(path: string, params: Record<string, string | number | undefined> = {}): URL {
    // path only comes from hard-coded constants below, never from MCP tool arguments.
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  private async fetchRaw(
    path: string,
    params: Record<string, string | number | undefined>,
    cookie: string,
  ): Promise<Response> {
    const url = this.buildUrl(path, params);
    try {
      return await this.fetcher(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Cookie: cookie },
        redirect: 'error', // Never forward credentials to a redirected host.
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`无法连接 RAP2：${reason}。确认 VPN、后端 API 地址、代理及证书配置。`);
    }
  }

  private async parseJsonResponse(response: Response): Promise<JSONObject> {
    const length = Number(response.headers.get('content-length'));
    if (length > 8 * 1024 * 1024) throw new Error('RAP2 返回数据超过 8 MiB，请缩小查询范围');
    const raw = await response.text();
    if (raw.length > 8 * 1024 * 1024) throw new Error('RAP2 响应过大，请缩小查询范围');
    let result: unknown;
    try {
      result = JSON.parse(raw);
    } catch {
      throw new Error(
        this.withLoginHint('RAP2 没有返回 JSON：可能填写了前端网址，或登录已过期被重定向。请确认 Delos API 后端地址或重新登录。'),
      );
    }
    if (!isObject(result)) throw new Error('RAP2 响应格式异常（不是对象）');
    return result;
  }

  private async get(path: string, params: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const cookie = await this.resolveCookie();
    if (!cookie) {
      throw new Error(this.withLoginHint('缺少有效的 RAP2 登录会话（未检测到本地会话文件或 RAP2_COOKIE）。'));
    }

    const response = await this.fetchRaw(path, params, cookie);
    if (response.status === 401 || response.status === 403) {
      throw new Error(this.withLoginHint(`RAP2 HTTP ${response.status}：会话已过期或无权限。`));
    }
    if (!response.ok) throw new Error(`RAP2 HTTP ${response.status}：${path} 请求失败`);

    const result = await this.parseJsonResponse(response);
    if (result.isOk === false) {
      const errorMessage = typeof result.errMsg === 'string' ? result.errMsg : '业务请求失败';
      const baseError = `RAP2 拒绝请求：${errorMessage}`;
      throw new Error(AUTH_ERROR_PATTERN.test(errorMessage) ? this.withLoginHint(baseError) : baseError);
    }
    if (!Object.prototype.hasOwnProperty.call(result, 'data')) {
      throw new Error('RAP2 响应缺少 data 字段，请检查是否对接 Delos API');
    }
    return result;
  }

  async checkAuthStatus(): Promise<AuthCheckResult> {
    const cookie = await this.resolveCookie();
    if (!cookie) {
      return {
        authenticated: false,
        message: this.withLoginHint('当前未检测到有效的 RAP2 登录会话。'),
      };
    }

    let response: Response;
    try {
      response = await this.fetchRaw('account/info', {}, cookie);
    } catch (error) {
      return {
        authenticated: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        authenticated: false,
        message: this.withLoginHint(`RAP2 会话已失效（HTTP ${response.status}）。`),
      };
    }

    if (response.status === 404) {
      try {
        const fallback = (await this.get('repository/list', { cursor: 1, limit: 1 })) as JSONObject;
        if (Array.isArray(fallback.data)) {
          return { authenticated: true, message: 'RAP2 登录会话有效' };
        }
      } catch (error) {
        return {
          authenticated: false,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      return {
        authenticated: false,
        message: this.withLoginHint('RAP2 未返回有效登录态。'),
      };
    }

    if (!response.ok) {
      return {
        authenticated: false,
        message: `RAP2 HTTP ${response.status}：会话校验失败`,
      };
    }

    let result: JSONObject;
    try {
      result = await this.parseJsonResponse(response);
    } catch (error) {
      return {
        authenticated: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (result.isOk === false) {
      const errorMessage = typeof result.errMsg === 'string' ? result.errMsg : '未登录或会话已过期';
      return {
        authenticated: false,
        message: this.withLoginHint(`RAP2 会话校验未通过：${errorMessage}`),
      };
    }

    if (isObject(result.data) && (
      typeof result.data.id === 'number'
      || typeof result.data.email === 'string'
      || typeof result.data.fullname === 'string'
    )) {
      return {
        authenticated: true,
        account: pick(result.data, ['id', 'fullname', 'email']),
        message: 'RAP2 登录会话有效',
      };
    }

    return {
      authenticated: false,
      message: this.withLoginHint('RAP2 当前处于未登录状态，请重新登录。'),
    };
  }

  async listRepositories(name?: string, page = 1, limit = 20): Promise<JSONObject> {
    const result = (await this.get('repository/list', { name, cursor: page, limit })) as JSONObject;
    return {
      repositories: asObjects(result.data).map((r) => pick(r, ['id', 'name', 'description', 'organizationId', 'updatedAt'])),
      pagination: result.pagination ?? null,
    };
  }

  async getRepository(id: number, maxInterfaces = 200): Promise<JSONObject> {
    const result = (await this.get('repository/get', { id, excludeProperty: 1 })) as JSONObject;
    if (!isObject(result.data)) throw new Error('仓库不存在或返回数据异常');
    const repo = result.data;
    let shown = 0;
    let total = 0;
    const modules = asObjects(repo.modules).map((mod) => {
      const interfaces = asObjects(mod.interfaces);
      total += interfaces.length;
      const remaining = Math.max(0, maxInterfaces - shown);
      const displayed = interfaces.slice(0, remaining).map((entry) =>
        pick(entry, ['id', 'name', 'method', 'url', 'description', 'moduleId'])
      );
      shown += displayed.length;
      return { ...pick(mod, ['id', 'name', 'description']), interfaces: displayed, interfaceCount: interfaces.length };
    });
    return {
      ...pick(repo, ['id', 'name', 'description', 'updatedAt']),
      modules,
      totalInterfaces: total,
      displayedInterfaces: shown,
      truncated: shown < total,
      hint: shown < total ? '增加 maxInterfaces 或使用 search_interfaces 定位接口' : undefined,
    };
  }

  async searchInterfaces(repositoryId: number, keyword = '', method?: string, limit = 30): Promise<JSONObject> {
    // Delos /interface/list has no pagination; filter name + URL locally.
    const result = (await this.get('interface/list', { repositoryId })) as JSONObject;
    const all = asObjects(result.data);
    const needle = keyword.trim().toLowerCase();
    const filtered = all.filter((itf) => {
      const joined = ['name', 'url', 'description']
        .map((key) => String(itf[key] ?? ''))
        .join(' ')
        .toLowerCase();
      return (!needle || joined.includes(needle)) &&
        (!method || String(itf.method ?? '').toUpperCase() === method.toUpperCase());
    });
    return {
      repositoryId,
      matchedCount: filtered.length,
      interfaces: filtered.slice(0, limit).map((itf) =>
        pick(itf, ['id', 'name', 'method', 'url', 'description', 'moduleId', 'repositoryId'])
      ),
      truncated: filtered.length > limit,
    };
  }

  async getInterface(id: number): Promise<JSONObject> {
    const result = (await this.get('interface/get', { id })) as JSONObject;
    if (!isObject(result.data)) throw new Error('接口不存在或返回数据异常');
    const itf = result.data;
    return pick(itf, [
      'id', 'name', 'url', 'method', 'description', 'status', 'bodyOption',
      'repositoryId', 'moduleId', 'requestProperties', 'responseProperties',
    ]);
  }
}
