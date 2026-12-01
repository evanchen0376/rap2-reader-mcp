#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { Rap2Client, type JSONObject } from './rap2.js';
import { createCookieProvider, resolveSessionFilePath } from './session.js';

const baseUrl = process.env.RAP2_BASE_URL ?? '';
const sessionFile = resolveSessionFilePath();
const cookieProvider = createCookieProvider({
  sessionFile,
  fallbackCookie: process.env.RAP2_COOKIE ?? '',
  expectedBaseUrl: baseUrl,
});

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const loginCommand = baseUrl.trim()
  ? `npm --prefix ${projectRoot} run login -- --base-url ${baseUrl.trim()}`
  : `npm --prefix ${projectRoot} run login -- --base-url <RAP2_BASE_URL>`;
const loginHint = `请在终端运行以下登录命令（会弹出可见浏览器窗口供你输入验证码，完成后直接重试，无需重启 MCP 客户端）：\n${loginCommand}`;

const client = new Rap2Client({
  baseUrl,
  getCookie: () => cookieProvider.getCookie(),
  loginHint,
  timeoutMs: Number(process.env.RAP2_TIMEOUT_MS || 15000),
});

function success(data: JSONObject) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

async function safeRun(action: () => Promise<JSONObject>) {
  try {
    return success(await action());
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
    };
  }
}

function createServer(): McpServer {
  const server = new McpServer({ name: 'rap2-reader', version: '1.0.0' });

  server.registerTool('get_auth_status', {
    description: '只读：检查当前 RAP2 登录会话状态、会话来源与过期提示（不返回任何 Cookie 明文）。',
    inputSchema: z.object({}),
  }, async () =>
    safeRun(async () => {
      const localStatus = cookieProvider.getStatus();
      const remoteCheck = await client.checkAuthStatus();
      return {
        authenticated: remoteCheck.authenticated,
        message: remoteCheck.message,
        source: localStatus.source,
        sessionFile: localStatus.sessionFile,
        updatedAt: localStatus.updatedAt ?? null,
        cookieNames: localStatus.cookieNames,
        account: remoteCheck.account ?? localStatus.account ?? null,
        loginCommand,
      };
    }));

  server.registerTool('list_repositories', {
    description: '只读：查询 RAP2 仓库列表；可按仓库名筛选和分页。',
    inputSchema: z.object({
      name: z.string().optional().describe('仓库名关键词，可省略'),
      page: z.number().int().min(1).default(1).describe('页码，从 1 开始'),
      limit: z.number().int().min(1).max(100).default(20).describe('每页仓库数'),
    }),
  }, async ({ name, page, limit }) => safeRun(() => client.listRepositories(name, page, limit)));

  server.registerTool('get_repository', {
    description: '只读：查看某个 RAP2 仓库的模块和接口摘要，不返回仓库 token 或成员隐私信息。',
    inputSchema: z.object({
      repositoryId: z.number().int().positive().describe('RAP2 仓库 ID'),
      maxInterfaces: z.number().int().min(1).max(1000).default(200)
        .describe('最多返回多少条接口摘要，防止上下文过大'),
    }),
  }, async ({ repositoryId, maxInterfaces }) =>
    safeRun(() => client.getRepository(repositoryId, maxInterfaces)));

  server.registerTool('search_interfaces', {
    description: '只读：在指定 RAP2 仓库按名称、URL、描述和 HTTP Method 搜索接口。',
    inputSchema: z.object({
      repositoryId: z.number().int().positive().describe('RAP2 仓库 ID，必填'),
      keyword: z.string().default('').describe('名称、URL 或描述关键词；空字符串表示不过滤'),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']).optional(),
      limit: z.number().int().min(1).max(100).default(30).describe('最大返回数量'),
    }),
  }, async ({ repositoryId, keyword, method, limit }) =>
    safeRun(() => client.searchInterfaces(repositoryId, keyword, method, limit)));

  server.registerTool('get_interface', {
    description: '只读：按接口 ID 读取 RAP2 API 详情，包含请求字段树和响应字段树。',
    inputSchema: z.object({
      interfaceId: z.number().int().positive().describe('RAP2 接口 ID'),
    }),
  }, async ({ interfaceId }) => safeRun(() => client.getInterface(interfaceId)));

  return server;
}

// stdout belongs exclusively to MCP JSON-RPC; diagnostics go to stderr.
try {
  serveStdio(createServer, {
    onerror: (error) => {
      console.error('RAP2 MCP 运行异常：', error);
    },
  });
} catch (error) {
  console.error('RAP2 MCP 启动失败：', error);
  process.exitCode = 1;
}
