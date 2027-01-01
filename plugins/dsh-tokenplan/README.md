# Token Plan 订阅（DSH 插件）

在 DSH Web GUI 的「设置 → Web 扩展 → Token Plan 订阅」中集中查看 Token Plan 订阅额度。入口与现有「使用统计」并列，不修改 `@linxin666/dsh-usage`。插件不新建独立服务进程，运行在 DSH Host 内。

> **验证状态**：插件安装、离线 mock、接口和页面初始渲染已验证；真实服务商额度 API 尚未用云账号 AK/SK 或各家 API Key 做线上实测。首次使用请在页面填入凭据，若某家返回字段不符会显示具体错误。

## 安装

- DSH：**Plugins → Add plugin**，选择本目录；或在终端中把本目录作为本地插件安装到当前 profile（具体命令以当前 DSH 版本的 Plugins 界面为准）。
- 安装后确认插件条目 `@local/dsh-tokenplan` 已启用，刷新 DSH Web GUI；入口在「设置 → Web 扩展 → Token Plan 订阅」。

### OpenWrt ipk / apk 一键安装包

- `router-panels` 的 GitHub Release 同时提供 `dsh-tokenplan` 的 `.ipk`（opkg）与 `.apk`（apk-tools 3）安装包。
- 安装包会在目标机已有 DSH 时，自动通过 `dsh plugin --profile web add` 把本插件注册到 web profile；卸载前自动从 profile 移除。插件源码位于 `/usr/share/router-panels/dsh-tokenplan/source`。
- 若安装时 DSH profile 还不存在，或需要注册到其他 profile，可手动执行：

  ```sh
  dsh-tokenplan-install install
  DSH_TOKENPLAN_PROFILE=<profile> dsh-tokenplan-install install
  ```

- 安装或卸载后刷新 DSH Web 页面；若入口未出现，重启 `dsh-web`。安装包不包含 DSH/Node 运行时。

## 页面内容

- **订阅额度卡片**：国内常见 10 家 Token Plan 的总额、已用、剩余、重置时间、套餐状态和模型 API Base URL。
- **凭据配置**：按服务商填写 AccessKey/SecretKey、SecretId/Key、API Key 或控制台 Cookie；凭据写入 DSH 凭据库（记录键 `dsh-tokenplan/<provider>`），HTTP 接口只返回“已配置”，不回传任何密钥。
- **手工额度兜底**：任何一家都可以手工填写总量/已用/剩余；接口查询失败或无公开接口时显示手工值。
- **本机 DSH 用量明细**：按今日/本周/本月/本年聚合 `/root/.dsh/dsh-usage/usage-ledger.json`，按服务商、模型列出输入/输出/缓存读/调用/估算费用。
- **刷新**：后台每 300 秒轮询一次；页面提供“立即刷新”。
- **重置额度统计**：页面提供“重置额度统计”按钮（带确认）。清空所有服务商的额度快照和手工额度，保留凭据和配置；本机 DSH 用量由「使用统计」插件单独管理，需在该插件中清理其账本。

## 首批 10 家与接口状态

| 服务商 | 额度接口 | 鉴权 | 当前状态 |
| --- | --- | --- | --- |
| 阿里云百炼 Token Plan | `GetSubscriptionStats`（`modelstudio.cn-beijing.aliyuncs.com/tokenplan/subscription/stats`） | 阿里云 RAM AK/SK（ACS3-HMAC-SHA256） | 已实现；个人版套餐是否返回席位取决于账号，未用真实 AK 验证 |
| 腾讯云 TokenHub | `DescribeTokenPlanPersonalPackage`（`tokenhub.tencentcloudapi.com`，Version 2026-03-22） | SecretId/SecretKey（TC3） | 已实现；未用真实密钥验证 |
| 百度千帆 Token Plan | 控制台 `tokenPlanPersonal/resource` | 控制台 Cookie | 已实现；个人版无 AK/SK 额度接口；Cookie 过期需重填 |
| 火山方舟 Agent Plan | `GetAFPUsage`（`ark.<region>.volcengineapi.com`） | 火山引擎 AK/SK（HMAC-SHA256） | 已实现；未用真实密钥验证 |
| 智谱 GLM Coding Plan | `/api/monitor/usage/quota/limit` | 模型 API Key | 已实现（解析复用 `dsh-balance-hub` 的 MIT 代码）；未用真实 Key 验证 |
| Kimi Coding Plan | `/coding/v1/usages` | 模型 API Key | 已实现（同上）；未用真实 Key 验证 |
| MiniMax Token Plan | `/v1/token_plan/remains`，兼容旧 `/v1/api/openplatform/coding_plan/remains` | 模型 API Key | 已实现（同上）；未用真实 Key 验证 |
| 小米 MiMo Token Plan | `https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan` | `tp-` 专属 API Key（Bearer） | 已实现；未用真实 Key 验证 |
| 七牛云 Token Plan | `GET /v4/stat/usage`（本自然月 Token 用量） | 七牛 AK/SK 或 `sk-` API Key | 已实现 Token 用量；订阅总额度需手工填写后才能算剩余 |
| 天翼云星辰 TokenHub | 暂无公开额度 API | — | 仅手工额度 + 本机用量 |

> “未用真实密钥验证”表示：端点、鉴权方式、响应字段按官方文档或已发布开源实现编写，但当前路由器上没有对应云密钥/Key，无法做线上核验。接入后若返回字段不同，页面会显示具体错误；可先用 `dsh-token-plan` 的字段说明修正。

### 已知限制

- **模型 API Key ≠ 云账号 AK/SK**。阿里、腾讯、火山等云的额度接口需要云账号或 RAM 子账号密钥；模型推理 Key 不能替代。百度千帆个人版没有 AK/SK 额度接口，只能控制台 Cookie。七牛需要 AK/SK 或 `sk-` API Key，且官方额度接口只给 Token 用量时无法自行得到订阅总额。
- 订阅额度是当前周期读数；**日/周/月/年明细来自本机 DSH 账本**，不是所有云厂商的历史账单。火山方舟 `GetAFPUsage` 自带 5 小时/日/周/月窗口，会直接显示在卡片中；其他厂商无历史用量接口的部分只显示当前额度 + 本机用量。
- 页面中的“模型 API Base URL”只记录和展示；额度查询始终使用内置官方端点，避免被任意 URL 引导去请求其他主机。
- 阿里云个人版 Token Plan 若 `GetSubscriptionStats` 不返回席位（接口可能只面向团队版），需要后续增加控制台 Cookie/数据网关适配；腾讯个人版同理若账号侧不开放该 Action，也会显示错误。

## 凭据与权限建议

- 凭据记录由 DSH Host 的 `credentials` 服务保存；不写入 `cordis.patch.yml`、状态文件或日志。状态文件 `/root/.dsh/dsh-tokenplan/state.json` 只保存非敏感额度快照和手工额度。
- 建议创建最小权限子账号：阿里 `GetSubscriptionStats` 对应的 RAM 权限、腾讯 TokenHub 只读权限、火山方舟只读权限、七牛 `aitoken/GetUsage`。
- 百度 Cookie 属临时登录态；不要把它粘贴到聊天或工单里，只在本页面输入框使用。

## HTTP 接口

均由 DSH WebServer 的 `auth: required` 保护，只允许当前 DSH 认证连接访问：

- `GET /api/dsh-tokenplan/overview`：服务商模板、凭据配置状态、当前额度/窗口/手工值/错误。
- `POST /api/dsh-tokenplan/refresh`：`{}` 刷新全部；`{ "providerId": "aliyun" }` 刷新一家。
- `POST /api/dsh-tokenplan/config`：`{ "providerId": "aliyun", "credentials": {...}, "manual": {...}, "clearCredentials": false }`。凭据字段留空表示保留原值。
- `GET /api/dsh-tokenplan/usage?period=day|week|month|year`：本机 DSH 用量明细。
- `POST /api/dsh-tokenplan/reset`：清空所有服务商的额度快照与手工额度，保留凭据；返回重置后的总览。进行中的轮询会按 generation 丢弃，避免重置后立即写回旧结果。

## 数据来源与出处

- 阿里云 Token Plan 订阅统计：<https://help.aliyun.com/zh/model-studio/get-subscription-stats>
- 腾讯云 TokenPlan 个人版套餐：<https://cloud.tencent.com/document/product/1823/140967>
- 火山方舟 GetAFPUsage：<https://docs.volcengine.com/docs/ark/get-afp-usage-api?lang=zh>
- 小米 MiMo 套餐余量：<https://mimo.mi.com/docs/zh-CN/api/asset/credits-get>
- 七牛 Token 用量：<https://developer-doc.qiniu.com/products/aitokenapi/usage-billing-api/0-new-usage-api>
- 腾讯 TC3、火山 HMAC、Kimi/GLM/MiniMax 解析器部分复用了 `dsh-balance-hub`（MIT，Copyright (c) 2026 d1019296026）；本包保留了 `LICENSE.balance-hub`。
- 百度千帆个人版 Cookie 契约参考 <https://github.com/yezi794/dsh-qianfan-token-plan>。

## 回滚

Plugin Manager 中禁用/移除 `@local/dsh-tokenplan` 即可。插件自己的状态文件 `/root/.dsh/dsh-tokenplan/state.json` 和 DSH 凭据库中的 `dsh-tokenplan/*` 记录不会自动删除，可手动清理。
