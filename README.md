# RAP2 Reader MCP（私有化 RAP2，只读）

给 Cursor、Claude Code / Claude Desktop 等 MCP 客户端提供 **4 个只读工具**：`list_repositories`、`get_repository`、`search_interfaces`、`get_interface`。

## 1. 安装

要求 Node.js >=20，且电脑能通过内网 / VPN 访问 RAP2 Delos API。

```bash
npm install
npm run build
npm test
```

## 2. 先确认 RAP2 后端地址

RAP2 的浏览器前端（Dolores）和后端（Delos）可能部署在不同域名。填写 **Delos HTTP API 的基础 URL**。可从浏览器开发者工具 Network 里定位 `repository/get?id=...` 请求来确认。若部署有反向代理路径前缀（如 `/api`），应包含在 `RAP2_BASE_URL` 中。

```bash
# 只做本机验证：不会写入数据。
curl -i 'https://你的rap2后端域名/repository/get?id=123' \
  -H 'Cookie: rap2:sess=...; rap2:sess.sig=...'
```

请求应返回带 `data` 的 JSON；若返回 HTML、302、403 或 `{ "isOk": false }`，先检查服务地址、登录态与访问权限。

### 获取 Cookie

1. 在浏览器登录公司 RAP2，打开开发者工具 Network（网络）。
2. 找到一条成功的 `repository/get` 请求，从 Request Headers（请求头）中复制 **完整的 Cookie 值**。
3. 将其配置到本机 MCP 的 `RAP2_COOKIE` 环境变量。不要把 Cookie 发给任何聊天助手，也不要提交 Git。

> RAP2 默认 session cookie 名是 `rap2:sess`，某些部署还会存在 `rap2:sess.sig`；务必以你们实际请求为准。Cookie 有有效期，过期需更新。若公司使用 SSO 或其他代理鉴权，可能需要调整认证适配。

## 3. Cursor 配置

在 `~/.cursor/mcp.json` 或项目的 `.cursor/mcp.json` 配置（把路径改为该项目 `dist/index.js` 的**绝对路径**）：

```json
{
  "mcpServers": {
    "rap2-reader": {
      "command": "node",
      "args": ["/绝对路径/rap2-reader-mcp/dist/index.js"],
      "env": {
        "RAP2_BASE_URL": "https://你的rap2后端域名",
        "RAP2_COOKIE": "rap2:sess=...; rap2:sess.sig=..."
      }
    }
  }
}
```

设置后在 Cursor 中重载 MCP 服务即可。Claude Desktop 也可使用相同的 stdio `mcpServers` 配置结构，但其配置文件位置不同。若公司的终端安全要求更高，应使用本机受保护的环境变量、密钥管理器或受信任的启动脚本，避免在项目共享文件写入会话 Cookie。

## 4. 可向 AI 发送的指令

- “列出我的 RAP2 仓库，并找到订单仓库 ID。”
- “在 RAP2 仓库 123 里搜索 URL 包含 `/user` 的 GET 接口。”
- “读取接口 ID 456 的请求 / 响应字段，生成 TypeScript 类型与 Axios 方法。”
- “参考 RAP2 仓库 123 中的接口，生成用户列表页面的数据请求代码。”

## 5. 工具行为

| Tool | RAP2 请求 | 参数 | 输出 |
| --- | --- | --- | --- |
| `list_repositories` | `GET /repository/list` | name、page、limit | 仓库摘要、分页 |
| `get_repository` | `GET /repository/get` | repositoryId、maxInterfaces | 模块、接口摘要（不含仓库 token） |
| `search_interfaces` | `GET /interface/list` | repositoryId、keyword、method、limit | 匹配的接口摘要 |
| `get_interface` | `GET /interface/get` | interfaceId | 请求和响应字段树 |

- 只请求预先写死的 GET 路由，不允许模型拼任意 URL 或执行写请求。
- 接口搜索在本地按 URL、名称、描述、Method 过滤。RAP2 原生 `/interface/list` 无分页，超大型仓库可能触发 8 MiB 的安全响应限制。
- 完整接口详情使用 Delos 的 `requestProperties` / `responseProperties` 层级字段。
- 默认 HTTP 超时 15 秒，可通过 `RAP2_TIMEOUT_MS` 调整。
- 为减少暴露，仓库响应仅返回摘要，不返回 token、成员或协作者对象；请求和响应字段内容仍可能包含内部业务信息。
- 本项目仅对 RAP2 原版 Delos 路由做了静态适配。私有化部署如果改过路由或权限，请相应调整代码。

## 6. 常见问题

**JSON 解析失败 / 返回 HTML**：通常是配置了 Dolores 前端地址，或登录态失效。复制浏览器 Network 里真实请求的后端域名和路径。

**没有权限**：检查 Cookie 和该账号对目标仓库的访问权限，`/interface/list` 与 `/interface/get` 不能仅凭仓库 token 绕过会话校验。

**MCP 连接不上**：`npm run build` 之后确认绝对路径正确；命令行单独执行 `npm run start` 会等待 stdin，不会打印任何协议输出（这是正常的）。

**`/api` 路径前缀**：默认 Delos `config.serve.path` 可以为空，但私有部署可能在反向代理中加上前缀，`RAP2_BASE_URL` 填到 API 前缀即可。

## 源码依据

- RAP2 Delos `src/routes/repository.ts`：https://github.com/thx/rap2-delos/blob/master/src/routes/repository.ts
- RAP2 Delos session：`src/config/config.prod.ts`
- MCP SDK v2：https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-server
