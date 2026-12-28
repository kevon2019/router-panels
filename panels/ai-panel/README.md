# Trae AI工作台（独立轻量 AI 面板）

独立部署在 QWRT 路由器上的轻量 AI 工作台，不把 DSH 当作 UI，也不依赖 Docker。  
Node.js 零第三方依赖，内置 SQLite；页面为原生 HTML/CSS/JS。官方 TRAE Work 网页不再内嵌，避免第三方站点登录/Cookie 限制。

## 访问

| 入口 | 地址 |
|---|---|
| 局域网 | `http://192.168.1.254:7865/` |
| 公网 | `https://trae.example.com/` |
| LuCI 内嵌 | LuCI 后台 → 服务 → “Trae AI工作台” |

登录密码：

```sh
cat /mnt/data/ai-panel/LOGIN_PASSWORD.txt
```

面板登录后才有 API 访问权限；`/healthz` 和静态登录页公开。旧的 `aip_...` 访问令牌已失效；登录后是内存 Cookie，面板重启或退出后需要重新输入密码。

## 运行方式

- procd 服务：`/etc/init.d/ai-panel`，已启用（`S96ai-panel`）。
- 启动脚本：`/mnt/data/ai-panel/run.sh`
- 运行参数：`runtime/node --jitless --max-old-space-size=128 --require /mnt/data/ai-panel/runtime/fetch-https-polyfill.cjs server.js`
  - `--jitless` 和 `LD_PRELOAD=/mnt/data/ai-panel/runtime/libmadvfix.so` 是本机内核要求，不要去掉。
  - `runtime/node` 是调用 `/mnt/apps/node24.22.3` 与 musl loader 的包装；`runtime/libmadvfix.so` 和 `runtime/fetch-https-polyfill.cjs` 是从本机 DSH 安装拷贝的兼容文件，因此面板运行不依赖 DSH 的启动脚本或 UI。
- 日志：`/mnt/data/ai-panel/log/server.log`（启动脚本会轮转）。

常用命令：

```sh
/etc/init.d/ai-panel status
/etc/init.d/ai-panel restart
tail -f /mnt/data/ai-panel/log/server.log
```

## 数据与配置

| 路径 | 说明 |
|---|---|
| `/mnt/data/ai-panel/config.json` | 端口、登录密码、公网 URL、默认系统提示、Web 抓取上限等；0600 |
| `/mnt/data/ai-panel/LOGIN_PASSWORD.txt` | 登录密码明文；0600 |
| `/mnt/data/ai-panel/data/panel.db` | SQLite：提供商、任务、消息、MCP 服务器、模板、自动化；0600 |
| `/mnt/data/ai-panel/workspace/` | 文件工具沙箱与“我的产物”；0700 |
| `/mnt/data/ai-panel/log/` | 服务日志 |
| `/mnt/data/ai-panel/public/` | 前端静态文件 |
| `/mnt/data/ai-panel/runtime/` | Node 包装、兼容 shim、fetch polyfill |
| `/mnt/data/ai-panel/test/` | 本地 mock 提供商与核心测试 |
| `/mnt/data/ai-panel/examples/mcp-demo.mjs` | 示例 MCP stdio 服务器 |

提供商 API Key 只保存在 SQLite（目录 0700）中，服务端调用时使用；接口只返回是否存在和脱敏预览。

## 已实现的功能

### 新建任务 / 任务

- 左侧“新建任务”按钮创建新任务，任务列表中可重命名、删除。
- 消息流式输出，工具调用与工具结果在任务中展示。
- 每个任务可设置系统提示词、选择模型、开关工具。
- 上下文估算与自动裁剪：发送前按提供商 `context_window` 和 `max_tokens` 粗略估算，超出时从最早的完整轮次开始裁剪；界面显示约多少 tokens。
- “清空上下文”删除当前任务全部消息。
- 这是轻量 MVP 的上下文管理；没有 DSH 的完整压缩/轨迹/分支能力。

### 模板库

- 保存可复用的系统提示词模板，支持添加、编辑、删除。
- “使用模板”会新建一个任务，并把模板提示词设为该任务的系统提示词。
- 模板与自动化相互独立；模板本身不会自动运行。

### 自动化

- 本地定时任务：名称、提示词、模型供应商/模型、间隔（5–1440 分钟）、启用/停用。
- 调度器每 60 秒检查一次；到期后在面板内创建 `[自动化] 名称` 任务并执行。
- 只读边界：自动化只能使用只读内置工具（`web_search`、`web_fetch`、`list_files`、`read_file`、`router_*`）；**不允许写文件、删除文件、MCP 子进程工具、shell、修改路由器配置、重启或断网**。不会提供公网触发/webhook。
- 可手动“立即运行”；运行结果在任务列表中查看。
- 自动化会调用模型并消耗 provider 额度；默认创建后启用，可随时停用。
- 这是本地 MVP，不是 Trae 的云端自动化。

### 插件市场

- 本地插件市场，聚合内置工具包和可安装的本地 MCP 示例；不镜像 Trae 官方插件市场。
- 内置工具包：路由器诊断（5 个只读工具）、网页检索、工作区文件。
- 可安装示例 MCP 服务器 `/mnt/data/ai-panel/examples/mcp-demo.mjs`，提供 `echo` / `server_time`。
- MCP 客户端只支持 **stdio**；MCP 进程以面板运行用户（root）权限执行，只应添加可信来源。
- 同时保留“Trae Work 远程 MCP”说明：面板作为远程 MCP Server，供外部 TRAE Work 网页版调用只读路由器工具。

### 模型供应商

- 手动添加/编辑/删除 OpenAI 兼容 API：名称、地址、API Key、模型列表、上下文窗口、最大输出、自定义请求头 JSON。
- “获取模型”调用提供商 `/models`；供应商表单里可以直接用填写的 Base URL/API Key 获取（无需先保存），保存后卡片也能再次获取。
- 地址、模型、Key、请求头均由服务端发起请求，浏览器不保存 Key。
- **Token Plan 订阅**：模型供应商页提供阿里云百炼 Token Plan（中国内地/国际新加坡）、腾讯云 TokenHub Token Plan（中国内地/国际新加坡）预设。Token Plan 使用官方 API Key（不是 OAuth 登录态）；先点“登录官方控制台”/“API Key 管理”创建/复制 Key，再点“使用预设”。面板不抓取官方登录 Cookie。
  - 阿里云百炼 Token Plan 中国内地 Base URL 模板：`https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`；国际：`https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`。API Key 以 `sk-sp-` 开头，`WorkspaceId` 在控制台“我的订阅 → Token Plan”查看；Key 与 Base URL 必须配套。
  - 腾讯云 TokenHub Token Plan 中国内地 Base URL：`https://tokenhub.tencentmaas.com/plan/v3`；国际：`https://tokenhub-intl.tencentmaas.com/plan/v3`。API Key 在 TokenHub 控制台“API Key 管理”创建；按开通地域使用，不支持跨地域/跨站点调用。
  - 填好 Base URL 和 API Key 后可直接在供应商表单里点“获取模型”（无需先保存）；保存后供应商卡片上也能再次获取。如果该套餐不返回模型列表，可手动填写控制台支持的模型 ID。其他官方提供 OpenAI 兼容 API Key/Base URL 的 Token Plan 可用“手动添加提供商”接入；面板不支持 Anthropic 原生协议。
- **Trae 官方订阅**：个人/团队订阅不提供通用模型 API；Trae 官方网页登录只是网页登录，不能转换成面板的模型清单或 API，面板无法获取/调用个人订阅模型。模型供应商页提供“打开 Trae 官方（登录/订阅）”外链；企业旗舰版官方 API 请按官方文档手动添加官方地址和 API Key，再在表单里点“获取模型”。
- 当前面板已有用户添加的 `DS`（DeepSeek）模型供应商。

### 我的产物

- 列出 `/mnt/data/ai-panel/workspace` 中由文件工具生成的文件。
- 文件可下载；目录可查看；单文件下载上限 20 MB。
- 只允许工作区内路径，拒绝目录穿越和指向工作区外的符号链接。
- 这是面板工作区文件，不是 Trae 官方“我的产物”。

### Trae Work 远程 MCP

面板仍可作为 MCP Server 暴露只读路由器诊断工具，供外部 TRAE Work 网页版使用：

| 传输 | 地址 |
|---|---|
| Streamable HTTP（优先） | `https://trae.example.com/mcp` |
| SSE（Trae 要求 SSE 时） | `https://trae.example.com/mcp/sse` |

鉴权密钥就是**面板登录密码**。在 TRAE Work 中通过“个人设置 → MCP → 添加 MCP Server”加入服务地址和密码，再把 `router_*` 工具加入自定义智能体。Trae Work 网页版在云端运行，必须使用公网地址，不能用 LAN IP。

官方 MCP 说明：[模型上下文协议 (MCP)](https://docs.volcengine.com/docs/trae-cn/model-context-protocol?lang=zh)、[TraeWork MCP 概述](https://www.w3cschool.cn/traeworkdocs/traework-mcp-overview.html)。

## 测试

核心后端测试（无网络依赖部分 + 本地 mock provider + demo MCP + 只读路由器工具）：

```sh
cd /mnt/data/ai-panel
LD_PRELOAD=/mnt/data/ai-panel/runtime/libmadvfix.so /mnt/data/ai-panel/runtime/node --jitless test/core.test.mjs
```

已覆盖：私网/回环拦截、工作区路径/符号链接逃逸、上下文裁剪、SQLite 持久化、mock 提供商流式文本和工具调用、MCP stdio 初始化与工具调用、只读路由器诊断工具。

另外在本机实测过：模板库增删改查、自动化用 mock 供应商执行只读 `list_files` 工具并生成任务、产物列表/下载、本地插件目录/示例 MCP 安装、模型供应商与任务保留。测试数据均已清理。模型获取也实测过：保存前用 mock `/models` 成功取到 `mock-1`，`{WorkspaceId}` 占位符被拒绝。

## 已知限制

- 面板作为模型客户端只支持 OpenAI Chat Completions 兼容协议；没有 Anthropic/Gemini 原生协议。
- 面板作为 MCP 客户端只支持 stdio；对外为 Trae 提供 Streamable HTTP / SSE MCP Server。
- Trae 官方个人/团队订阅没有通用模型 API，面板无法把它作为模型供应商；只有企业旗舰版等官方 API 可通过手动 Provider 接入。
- 没有 DSH 的 Agent 工具生态、插件包/UI 插件、文件树上传、轨迹、分支、完整上下文压缩。
- 自动化只读、不暴露公网触发；没有 Trae 的云端/事件触发自动化。
- 单用户、单登录密码；没有多用户/角色/审计。
- 提供商 API Key 在 SQLite 中明文保存（依赖目录 0700 与服务端权限保护）。
- 模型调用由路由器服务端发起；如果模型供应商在路由器网络不可达，需要自行解决出站代理/网络。
- 路由器工具只用固定的只读命令；如需改配置、重启服务或断网，需要另行设计授权机制，不要直接加 shell 工具。

## 安全

- 登录密码是面板的唯一鉴权；请勿公开 `/mnt/data/ai-panel/LOGIN_PASSWORD.txt`。
- Trae MCP 复用登录密码作为鉴权密钥；MCP 是公网入口，请使用强密码并保留登录限速。
- 自动化只读，不能写文件/删文件/调 MCP/执行 shell/改路由器状态；仍会消耗模型额度，请在可控范围内使用。
- 提供商 Key 在 SQLite 中明文保存；依赖数据目录 0700 与服务端权限。
- MCP stdio 服务器会以 root 权限在路由器上运行；只添加可信服务器。
- 文件工具只允许工作区；没有 shell 工具。
- `web_fetch` 默认阻止 loopback、RFC1918 等私网地址；如需访问内网服务需要改 `config.web.allowPrivate`（不建议在公网暴露时打开）。
- 面板不再内嵌官方 Trae 网页；`frame-src` 已收紧为 `'self'`。`frame-ancestors` 只允许 LAN LuCI 和 `*.example.com` 的 LuCI 页面嵌入面板；`X-Frame-Options` 已移除以便 LuCI iframe 使用。

## 回滚

```sh
/etc/init.d/ai-panel stop
/etc/init.d/ai-panel disable
```

删除 Cloudflare 隧道 ingress 的 `trae.example.com` 条目后，再决定是否保留 `/mnt/data/ai-panel`。  
隧道修改前的配置备份在 `/mnt/data/ai-panel/cf-tunnel-before-*.json`。  
LuCI 回滚：删除 `/usr/lib/lua/luci/controller/trae.lua` 和 `/usr/lib/lua/luci/view/trae.htm`，清 `/tmp/luci-indexcache*` 后重新登录 LuCI。
