# RAP2 Reader MCP（私有化 RAP2，只读）

给 Antigravity、Cursor、Claude Code / Claude Desktop 等 MCP 客户端提供 **5 个只读工具**：`get_auth_status`、`list_repositories`、`get_repository`、`search_interfaces`、`get_interface`。

## 1. 安装与构建

要求 Node.js `>= 20`，且电脑能通过内网 / VPN 访问 RAP2 Delos API。

```bash
npm install
npm run build
npm test
```

## 2. 登录方式（推荐：可见浏览器一键登录 + 会话热加载）

当 RAP2 开启图形验证码或 SSO 登录时，不再需要打开 F12 手动复制 Cookie 或修改 MCP 环境变量：

1. 在终端运行登录命令（会弹出可见浏览器窗口，由你本人正常输入账号、密码和验证码登录）：

```bash
npm run login -- --base-url http://rap2.1000ku.cn:38080
```

2. 登录校验成功后，脚本会自动提取 `HttpOnly` 会话 Cookie（过滤 `_ga` 等统计 Cookie），以 `0600` 权限保存到 `~/.rap2-reader/session.json` 并自动关闭窗口。
3. 之后 MCP 每次请求都会自动热读取该会话文件；**会话过期后只需重新跑一次 `npm run login`（或加 `--force` 强制重新登录），无需重启 MCP 客户端**。

常用可选参数：
- `--login-url <url>`：当前端登录页与后端 API 地址不同时指定登录页地址。
- `--force`：打开浏览器前先清除旧 Cookie，强制重新登录。
- `--browser-path <path>`：本机未装 Chrome/Edge 时手动指定 Chromium 内核浏览器路径。
- 仍兼容通过环境变量 `RAP2_COOKIE` 传入静态 Cookie（优先级低于同源的 `~/.rap2-reader/session.json`）。

## 3. MCP 客户端配置

在 `~/.gemini/config/mcp_config.json`（Antigravity）或 `~/.cursor/mcp.json` 中配置（注意把 `command` 设为 `>= 20` 的 Node 绝对路径、`args` 设为本项目 `dist/index.js` 的绝对路径）：

```json
{
  "mcpServers": {
    "rap2-reader": {
      "command": "/绝对路径/node",
      "args": ["/绝对路径/rap2-reader-mcp/dist/index.js"],
      "env": {
        "RAP2_BASE_URL": "http://rap2.1000ku.cn:38080"
      }
    }
  }
}
```

配置后重启一次客户端即可；此后刷新登录态只需在终端运行 `npm run login`，不必再改配置或重启客户端。

## 4. 可向 AI 发送的指令

- “检查当前 RAP2 登录状态。”
- “列出我的 RAP2 仓库，并找到订单仓库 ID。”
- “在 RAP2 仓库 123 里搜索 URL 包含 `/user` 的 GET 接口。”
- “读取接口 ID 456 的请求 / 响应字段，生成 TypeScript 类型与 Axios 方法。”
- “参考 RAP2 仓库 123 中的接口，生成用户列表页面的数据请求代码。”

## 5. 工具行为

| Tool | RAP2 请求 | 参数 | 输出 |
| --- | --- | --- | --- |
| `get_auth_status` | `GET /account/info`（或兜底校验） | 无 | 登录态、会话来源、更新时间、Cookie 键名与登录命令（不含 Cookie 明文） |
| `list_repositories` | `GET /repository/list` | name、page、limit | 仓库摘要、分页 |
| `get_repository` | `GET /repository/get` | repositoryId、maxInterfaces | 模块、接口摘要（不含仓库 token） |
| `search_interfaces` | `GET /interface/list` | repositoryId、keyword、method、limit | 匹配的接口摘要 |
| `get_interface` | `GET /interface/get` | interfaceId | 请求和响应字段树 |

- 只请求预先写死的 GET 路由，不允许模型拼任意 URL 或执行写请求。
- 接口搜索在本地按 URL、名称、描述、Method 过滤。RAP2 原生 `/interface/list` 无分页，超大型仓库可能触发 8 MiB 的安全响应限制。
- 完整接口详情使用 Delos 的 `requestProperties` / `responseProperties` 层级字段。
- 默认 HTTP 超时 15 秒，可通过 `RAP2_TIMEOUT_MS` 调整；自定义会话文件路径可通过 `RAP2_SESSION_FILE` 指定。
- 为减少暴露，仓库响应仅返回摘要，不返回 token、成员或协作者对象；请求和响应字段内容仍可能包含内部业务信息。

## 6. 常见问题

**会话过期 / HTTP 401 / 返回 HTML**：执行 `npm run login -- --base-url <RAP2_BASE_URL> --force` 在弹出的浏览器中重新过验证码登录，完成后直接重试提问即可，无需重启 MCP 客户端。

**没有权限**：检查账号对目标仓库的访问权限，`/interface/list` 与 `/interface/get` 不能仅凭仓库 token 绕过会话校验。

**MCP 连接不上**：确认 `npm run build` 已执行，且 `command` 指向 Node `>= 20` 的绝对路径（避免桌面端非交互环境默认命中旧版 Node 18）。

**`/api` 路径前缀**：默认 Delos `config.serve.path` 可以为空，但私有部署可能在反向代理中加上前缀，`RAP2_BASE_URL` 填到 API 前缀即可。

## 源码依据

- RAP2 Delos `src/routes/repository.ts`：https://github.com/thx/rap2-delos/blob/master/src/routes/repository.ts
- RAP2 Delos session：`src/config/config.prod.ts`
- MCP SDK v2：https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-server
