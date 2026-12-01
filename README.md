# RAP2 Reader MCP（私有化 RAP2，只读）

给 Antigravity、Cursor、Claude Code / Claude Desktop 等 MCP 客户端提供 **5 个只读工具**：`get_auth_status`、`list_repositories`、`get_repository`、`search_interfaces`、`get_interface`。

## 1. 安装与构建

要求 Node.js `>= 20`，且电脑能通过内网 / VPN 访问 RAP2 Delos API。

```bash
npm install
npm run build
npm test
```

## 2. 配置 MCP 客户端

在 `~/.gemini/config/mcp_config.json`（Antigravity）或 `~/.cursor/mcp.json` 中配置（注意把 `command` 设为 `>= 20` 的 Node 绝对路径、`args` 设为本项目 `dist/index.js` 的绝对路径）：

```json
{
  "mcpServers": {
    "rap2-reader": {
      "command": "/绝对路径/node",
      "args": ["/绝对路径/rap2-reader-mcp/dist/index.js"],
      "env": {
        "RAP2_BASE_URL": "http://rap2.1000ku.cn:38080",
        "RAP2_LOGIN_URL": "http://rap2.1000ku.cn",
        "RAP2_SYNC_PORT": "38991"
      }
    }
  }
}
```

> 说明：MCP 进程启动后会自动在本地 `127.0.0.1:38991` 开启会话接收端（只允许本地 Chrome 扩展提交会话，拒绝普通网页访问）。

## 3. 在主 Chrome 加载本地扩展（一键同步登录态）

当 RAP2 需要账号密码 + 图形验证码登录时，直接复用你平时已打开的主 Chrome 即可：

1. 在 Chrome 地址栏打开 `chrome://extensions/`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择本项目的 `chrome-extension/` 目录。
3. 平时正常在主 Chrome 登录 `http://rap2.1000ku.cn`。
4. 需要同步或刷新会话时，点击浏览器右上角 **RAP2 MCP Session Sync → 一键同步到 MCP**。
5. 扩展会将主 Chrome 中的 `HttpOnly` 会话 Cookie 校验后写入 `~/.rap2-reader/session.json`（权限 `0600`，自动剔除 `_ga` 等统计 Cookie），**MCP 热加载立即生效，无需重启客户端**。

> 兜底：若需要单独启动同步接收服务，可运行 `npm run sync-server`；仍兼容通过环境变量 `RAP2_COOKIE` 传入静态 Cookie（同源下优先级低于 `~/.rap2-reader/session.json`）。

## 4. 可向 AI 发送的指令

- “检查当前 RAP2 登录状态。”
- “列出我的 RAP2 仓库，并找到订单仓库 ID。”
- “在 RAP2 仓库 123 里搜索 URL 包含 `/user` 的 GET 接口。”
- “读取接口 ID 456 的请求 / 响应字段，生成 TypeScript 类型与 Axios 方法。”
- “参考 RAP2 仓库 123 中的接口，生成用户列表页面的数据请求代码。”

## 5. 工具行为

| Tool | RAP2 请求 | 参数 | 输出 |
| --- | --- | --- | --- |
| `get_auth_status` | `GET /account/info`（或兜底校验） | 无 | 登录态、会话来源、更新时间、Cookie 键名与扩展同步信息（不含 Cookie 明文） |
| `list_repositories` | `GET /repository/list` | name、page、limit | 仓库摘要、分页 |
| `get_repository` | `GET /repository/get` | repositoryId、maxInterfaces | 模块、接口摘要（不含仓库 token） |
| `search_interfaces` | `GET /interface/list` | repositoryId、keyword、method、limit | 匹配的接口摘要 |
| `get_interface` | `GET /interface/get` | interfaceId | 请求和响应字段树 |

- 只请求预先写死的 GET 路由，不允许模型拼任意 URL 或执行写请求。
- 接口搜索在本地按 URL、名称、描述、Method 过滤。RAP2 原生 `/interface/list` 无分页，超大型仓库可能触发 8 MiB 的安全响应限制。
- 完整接口详情使用 Delos 的 `requestProperties` / `responseProperties` 层级字段。
- 默认 HTTP 超时 15 秒，可通过 `RAP2_TIMEOUT_MS` 调整；自定义会话路径可通过 `RAP2_SESSION_FILE` 指定；设置 `RAP2_SYNC_PORT=0` 可关闭内置同步监听。
- 为减少暴露，仓库响应仅返回摘要，不返回 token、成员或协作者对象；请求和响应字段内容仍可能包含内部业务信息。

## 6. 常见问题

**扩展提示“同步服务离线”**：确认已重启一次客户端加载 `rap2-reader` MCP，且 `mcp_config.json` 中的 `command` 指向 Node `>= 20` 的绝对路径；也可在终端临时执行 `npm run sync-server`。

**会话过期 / HTTP 401 / 返回 HTML**：在主 Chrome 重新登录一次 RAP2，再点击扩展图标 **一键同步到 MCP** 即可，无需重启 MCP 客户端。

**没有权限**：检查账号对目标仓库的访问权限，`/interface/list` 与 `/interface/get` 不能仅凭仓库 token 绕过会话校验。

**`/api` 路径前缀**：默认 Delos `config.serve.path` 可以为空，但私有部署可能在反向代理中加上前缀，`RAP2_BASE_URL` 填到 API 前缀即可。

## 源码依据

- RAP2 Delos `src/routes/repository.ts`：https://github.com/thx/rap2-delos/blob/master/src/routes/repository.ts
- RAP2 Delos session：`src/config/config.prod.ts`
- MCP SDK v2：https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-server
