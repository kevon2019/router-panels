# 智能分流控制面板（Smart Proxy Control Panel）

> 2027-01-01：自 `luci-app-netcenter` 发布后，原 LuCI 入口 `smartproxy.lua` / `smartproxy.htm` 已移除；智能分流模块统一在 **网络 → 智能网络管控面板** 中管理。本目录保留智能分流后端引擎、应用库、`/smartproxy/` 独立界面及相关服务脚本，不再单独发布 `luci-app-smart-proxy` / `luci-app-smart-proxy-apps` 两个安装包。

局域网：`http://192.168.1.254:3037/`

外网：`https://fenliu.example.com/`（Cloudflare Tunnel，远程托管的 `router-tunnel`）

登录密码：**Open-Box 面板当前密码**。可在路由器 SSH 执行 `open-box password` 查看。

> 模式说明：Open-Box 面板的 profile 生成器会生成 TUN（`tun-in`，没有 7892），本面板现在同时支持 **redirect 和 TUN** 两种运行配置，并始终以当前 OpenBox 配置为基座叠加，保留面板的节点/订阅/配置变更和当前模式。2026-12-24 已新增独立守护 `/etc/init.d/redirect-firewall-guard`：7892 在监听时自动保留 `OPENBOX_REDIR` 跳转，7892 消失时自动撤掉跳转和 CN 旁路，因此 Open-Box 面板可以正常“应用 / 重启内核”、升级版本和内核，不会再因为跳转指向无人监听的 7892 而回 RST/断网。Open-Box 自动重启和自动更新仍保持关闭（避免无提示重建配置）；手动升级/应用后在本面板点“应用更改/修复漂移”即可把叠加规则合并到新配置中。

## 2026-12-28 09:55 更新（GitHub 兜底改走 Github 代理组 + dns-proxy 远程 DNS，修复主站/raw/镜像）

- **问题**：OpenBox 面板 profile 的 `autoRestart.enabled`（每日 04:00）和 `updates.openbox.auto`（每 7 天 06:00）实际仍为开启，04:00 重建 config 会清掉 smart-proxy 叠加层；同时当前宽带直连 GitHub 主站仓库页/releases/archive、raw/objects 与 S3/Fastly 发布资源被阻断或极不稳定，而 GitHub 专用兜底此前强制 `直连` 并把域名固定到本机 DNS 看到的国内 CDN IP（`ob-gh-accel`），导致“首页能开、仓库页/下载打不开”。
- **修复**：
  - OpenBox profile：`autoRestart.enabled=false`、`updates.openbox.auto=false`（`dns.filter.autoUpdate.enabled` 原已 false）；面板 API/DB 双重确认，重启面板后叠加层不再被每日清除。
  - `lib/overlay.mjs`：GitHub 专用兜底路由（含精确 S3/Fastly 域名与 `GITHUB_DNS_SUFFIXES`）统一指向 `Github` 代理组；GitHub DNS 改走 `dns-proxy`（经“国外”组远程解析），不再插入 `ob-gh-accel` hosts DNS，避免把 github.com 固定到国内 CDN IP。可在 OpenBox 面板的 Github 组切换代理/直连。
  - `lib/github-accel.mjs`：保留方案映射但仅用于精确 S3/Fastly 路由域名列表与镜像参考；镜像测速改为经本机 7891（等同设备路径）；参考镜像列表收敛为 `gh-proxy.com` / `gh-proxy.org` / `edgeone.gh-proxy.org` / `wget.la`，移除设备路径不稳定的 `ghproxy.net` / `gh.monlor.com` / `ghproxy.monkeyray.net`。
- **实测（LAN 路径，经 127.0.0.1:7891）**：`github.com/kevon2019/router-panels` 200/221KB、releases 200、archive 200/887KB、raw 200/7.5KB、镜像 archive 200/887KB；DNS `github.com` 解析为 20.200.245.247、`raw.githubusercontent.com` 为 185.199.108.109.133；参考镜像 4/4 可用（gh-proxy.com / gh-proxy.org / edgeone.gh-proxy.org / wget.la）；GitHub 五方案全部有效，selected=merged。
- **已知固件限制**：内核 5.4.213 的 nftables 缺少 set 后端/bitwise 等扩展，`inet openbox` entry-bypass 表安装失败（日志 `failed to install nft table inet openbox`），且 auto_redirect 曾因此崩溃。已用 `/opt/open-box/data/auto-redirect-disabled` + init 运行时兼容配置强制纯 TUN，核心稳定；GitHub 访问不依赖该 nft 表。不要为验证重启设备。

## 2026-12-28 01:34 更新（发现页当前活动连接 / 最近一周连接布局重做，增加显示条数）

- 当前活动连接与最近一周连接两个卡片重做工具栏和表格：
  - 工具栏统一为“搜索 + 显示条数 + 共 N 条 + 清除筛选”；显示条数可选 50 / 100 / 200 / 500 / 全部，默认“全部”。
  - 当前活动连接接口请求上限从 500 提高到 2000；按钮/工具栏不再把实时连接限制在 440px 高度，表格可视高度提高到 70vh。
  - 当前活动连接表格由 9 列精简为 7 列：设备（含 IPv4/IPv6）、访问目标（含网络/目标 IP）、连接/最后采样、时长、流量、链路/规则、操作（关联查询）。
  - 最近一周连接表格由 9 列精简为 7 列：设备（含 IP）、访问目标（含识别状态）、连接（含当前活动数）、最近连接/最后活动、时长（含采样数）、流量、操作（关联查询/加入库）。
  - 最近一周连接表增加行数选择和分页前截断提示；当前活动连接超过所选条数时也显示截断提示。
  - 这两个表格都使用 `conn-table` 样式：980px 最小宽度、70vh 滚动高度、行 hover、粘性表头和紧凑的两行单元格。
- 操作区整理：
  - “实时：开/关”按钮移到当前活动连接卡片，卡片还增加“刷新”按钮。
  - 最近一周连接卡片只保留“自动更新”状态和“重新统计”；“重建识别库 / 一键清空 / 恢复统计 / 未识别明细”收拢到“更多操作”栏，减少原头部的按钮堆叠。
- 本次仅修改前端 `public/app.js`、`public/style.css`；没有后端/数据库改动，没有执行 apply。服务无需重启，刷新页面即可看到。
- 当前状态：用户在 `2026-12-27T17:31:21Z` 已应用“引擎直连并入国内策略组”，当前 `pending=false`、`drift=false`、已应用路由 255、DNS 126；本次最终检查 `MemAvailable` 约 192MB（低于 200MB 警戒线），未再执行重任务。
- 静态验证：`node --check public/app.js` 通过；渲染测试覆盖显示条数默认“全部”、数字截断、筛选栏、7 列表格、实时/一周空状态、实时自动按钮与刷新按钮、截断提示。
- 详细记录：`/root/dsh-ws1/智能分流面板-发现页连接卡片布局-20261228.md`。

## 2026-12-28 01:26 更新（引擎直连并入 OpenBox 国内策略组）

- 用户确认按“全部合并”处理：`direct`（固定直连）统一并入 OpenBox 策略组 `国内`，包括自动归集条目。当前 OpenBox 的 `国内` 是 `selector` 策略组，默认成员为 `直连`，所以当前行为相同；以后修改 `国内` 策略组会同时影响这些条目。
- 前端目标选择器移除 `direct` 类型：
  - 设备基础 / AI 为 4 类（OpenBox 策略、自动优选、节点组、具体节点）；
  - 设备例外附加沿用原策略后为 5 类；应用附加跟随组默认目标后为 5 类；分类默认附加不设置后为 5 类。
  - `TARGET_TYPE_DEFS.direct` 仅保留旧配置兼容显示（“固定直连（旧配置）”），不再出现在可选类型中。
  - 设备弹窗移除“整机直连”快捷预设，现为：全部国内 / 整机代理（国外）/ 跟随应用库。
  - 设备弹窗、应用弹窗、使用方式等“引擎直连”字样全部移除。
  - 发现页未识别项“加入库”的默认预选目标由 `direct` 改为 `policy:国内`。
- 后端默认同步改为 `policy:国内`：
  - `lib/auto-collect.mjs` 新建自动归集条目的目标由 `direct` 改为 `policy:国内`；类别/条目的说明由“默认直连（绕过四引擎）”改为“默认跟随 OpenBox 策略组「国内」（该组当前默认直连）”。
  - `lib/collection-ai.mjs` 不再把 `direct` 列入可用目标；AI 返回 `direct/直连` 时兼容映射到 `policy:国内`；AI prompt 改为优先选择 `policy:国内`。同时不再接受 `reject` 目标（与之前从目标选择器删除引擎拒绝保持一致）。
  - `lib/db.mjs` 新库种子中的国内服务条目由 `direct` 改为 `policy:国内`。
- 数据库迁移（当前用户）：
  - 16 条自动归集条目（`kind=auto-collect`）`direct` → `policy:国内`，并更新条目说明；
  - 设备 `X55上网卡` 基础策略 `direct` → `policy:国内`；
  - 设备组例外、设备应用例外、分类默认目标中的 direct 均为 0，无需迁移；
  - 迁移后 `items` 中 `policy:国内` 共 85 条；设备基础策略 7 条 `policy:国内` + 1 条跟随应用库，共 8 条记录；
  - 迁移写入审计 `direct-merge-domestic`。
- 当前状态：迁移后 `pending=true`、`drift=false`、`lastApplyAt=2026-12-27T17:06:20.701Z`；已应用的路由仍为 255、DNS 126（旧的 direct 规则仍在生效）。**需要用户在面板点“应用”后，16 条自动归集条目和 X55 上网卡才会改走国内策略组。DSH 没有执行 apply。**
- 验证：目标类型数量 4 / 5 / 5 / 5；目标类型下拉不含“引擎直连”“引擎拒绝”；`/api/catalog` 中 direct 0 条、policy:国内 85 条；数据库 `items/device_policies/device_group_policies/device_item_policies/categories` 的 direct 均为 0；`/api/state` 无 errors/warnings。
- 服务已重启加载新代码（只重启 smart-proxy，未重启网络/OpenBox，未 apply）；最终检查 `MemAvailable` 约 166MB（低于 200MB 警戒线），已停止重任务。
- 备份：`/mnt/data/smart-proxy/backups/pre-merge-direct-domestic-20261228-012502/`（代码 + `data.db.consistent`：items=110、devices=8、directItems=16、directDevices=1、sessions=8035）。
- 详细记录：`/root/dsh-ws1/智能分流面板-引擎直连合并到国内策略-20261228.md`。

## 2026-12-28 01:18 更新（目标选项再精简：删除引擎拒绝）

> 后续 01:26：引擎直连也已并入 OpenBox 策略组“国内”；最终目标类型为 4 / 5 / 5 / 5。以下为 01:18 时点记录。

- 所有目标选择器的“目标类型”移除 `引擎拒绝`：设备基础 / AI 现在为 5 类（OpenBox 策略、自动优选、节点组、具体节点、引擎直连）；设备例外附加沿用原策略后为 6 类；应用目标附加跟随组默认目标后为 6 类；分类默认目标附加不设置后为 6 类。
- 设备弹窗快捷预设移除“整机拒绝”。目标类型列表中不再出现“引擎拒绝”。
- 说明继续简化：
  - OpenBox 策略：“使用 OpenBox 现有策略（如国内、国外、AI 等）。”
  - 引擎直连：“由引擎直接出站，不经过 OpenBox 策略。”
- `reject` 仍保留在目标字符串解析与服务端 API 中仅用于旧数据兼容；当前数据库检查 `items / device_policies / device_group_policies / device_item_policies` 的 reject 使用数为 0，分类默认目标也为 0。
- 设备弹窗、应用弹窗、使用方式等文案同步移除“引擎拒绝”；“整机拒绝”不再出现在新建入口。
- 静态测试：类型下拉数量为 5 / 6 / 6 / 6（设备基础 / 设备例外 / 应用 / 分类默认），类型列表不含“引擎拒绝”，策略与引擎直连说明分别为“使用 OpenBox 现有策略…”和“由引擎直接出站…”。
- 本次是前端静态改动，无后端/数据库变更；当前已应用状态与 8 台设备策略、25 个设备应用库组例外均不受影响。
- 详细记录：`/root/dsh-ws1/智能分流面板-目标选择器分类优化-20261228.md`（已同步更新引擎拒绝移除与说明简化）。

## 2026-12-28 01:16 更新（发现页：移除 2 小时连接 + 设备与最近访问 30 天 + 布局重做）

### 1. 移除最近 2 小时视图与已结束会话区

- 删除“最近 2 小时连接”卡片、“最近 2 小时连接会话（含已结束）”列表、无活动连接时的“最近 10 条采样会话”回退，以及前端 `S.discovery2h` / `/api/discovery?hours=2` 请求与轮询。
- 顶部卡片标题改为“当前活动连接”，只显示正在活动的连接；没有活动连接时只显示“当前没有活动连接”，不再展示已结束会话。
- 前端实时请求改为 `/api/discovery/live?active=1`：后端只查询 `closed_at IS NULL` 且最近采样有效的活动连接，返回 `recent: []`，不再把 2 小时会话送到页面。
- “最近一周连接”保留；连接表提示、周卡片提示、自动刷新按钮都改为“当前活动连接 + 最近一周汇总”的表述。
- 旧的 `/api/discovery?hours=2` 与默认 `/api/discovery/live` 参数保留用于兼容，但页面不再请求。

### 2. 30 天最近访问（连接会话）与 API

- 5 秒采样表 `connection_sessions` 的保留时间从 168 小时改为 **30 天**；清理条件改为 `last_seen_at < 30 天前`，并新增 `(device_key,last_seen_at)` 索引。
- 新 API：`GET /api/discovery/access?device_key=<key>&source_ip=<ip>&hours=720&limit=50&offset=0&q=<筛选>`：
  - 返回 `total / limit / offset / sessions / from / retentionHours`；
  - 只查询该设备的采样连接会话（设备 key 匹配，另兼容 device_key 为空时按 source_ip 匹配）；
  - 按最后活动时间倒序分页，默认每页 50 条，最大 200 条；
  - `q` 用 `instr(LOWER(host/destination_ip))` 筛选，不使用通配符；
  - 会话包含开始、结束（或当前活动）、时长、上下行流量、网络、规则、链路等字段；
  - 继续遵守“一键清空”的统计起点。
- 设备卡片新增 **最近访问（30天）** 按钮，打开弹窗后按设备分页查看全部 30 天采样会话；支持域名 / 目标 IP 搜索、上一页/下一页、刷新、关联查询；活动会话和已结束会话都在列表中。
- 主机关联查询的 `hours` 上限同步放宽到 720 小时；页面查询窗口为 30 天（`/api/discovery/lookup` 与 `openLookup` 均使用 720）。
- 说明：会话来自面板每 5 秒采样 OpenBox 连接表；短于采样间隔的连接可能不会单独出现。该限制会显示在最近访问弹窗内。

### 3. 设备与主要访问布局重做

- 删除原“设备与主要访问”宽表格（行内塞入每条设备的最多 50 条域名、9 列横向滚动）。
- 改为响应式设备卡片网格（2 列，窄屏 1 列），每张卡片包含：
  - 设备名称 / 在线状态 / IPv4、IPv6、MAC；
  - 近 7 天流量、近 7 天连接、当前活动、最近活动、最长采样时长、7 天采样会话；
  - 访问目标数、未识别数、节点摘要；
  - 基础策略与可选例外数量；
  - **主要访问（近 7 天）** 前 3 条（原有加入库 / 关联查询操作保留）；
  - **最近访问（30天）** 按钮；
  - 改名、设置策略按钮。
- 卡片区域带搜索框和排序（流量 / 连接 / 最近 / 名称）；设备卡片仍按 `devices` 过滤范围工作。
- 页面顺序改为：当前活动连接 → 最近一周连接 → 设备与主要访问 → 自动归集 → 未识别域名 / IP；设备访问区不再埋在最后。
- 顶部“设备分流中心”继续实时显示每台设备的三级策略规则。

### 验证与当前状态

- 服务重启后 `/api/state`：`pending=false`、`drift=false`、`errors=[]`、`warnings=[]`。
- `/api/discovery/live?active=1`：当前活动 10 条，`recent=[]`。
- 用现有“华为平板-TGR-W10”只读测试 `/api/discovery/access`：`total=4435`、每页 50 条、第一页 50 条；`q=googlevideo&offset=50` 返回 50 条、`total=941`；分页和筛选正常。
- `connection_sessions` 现有 8018 条（2026-12-26 04:58 至 2026-12-27 17:16），`idx_conn_sessions_device_last` 已创建。
- 前端静态渲染测试覆盖了设备卡片（含 30 天按钮、主要访问、策略摘要）和最近访问弹窗（总计、分页、活动/已结束、关联按钮）。
- 当前用户已应用状态（`2026-12-27T17:06:20Z`）：8 条设备策略记录（6 条 `policy:国内` + 1 条直连 + 1 条跟随应用库）、25 个设备应用库组例外（20 个沿用原策略 + 5 个策略国外）、0 个设备应用例外；编译后的设备基础规则 7 条，路由 255、DNS 126；`pending=false`。
- DSH 未执行 apply；本次只重启了 smart-proxy 面板服务。当前没有测试设备 / 测试会话写入。
- 备份：`/mnt/data/smart-proxy/backups/pre-discovery-30day-layout-20261228-011622/`（代码检查点 + `data.db.consistent`，8 台设备策略、8018 条会话）；以及 `pre-target-picker-20261228-004833/`（目标选择器改版前）。
- 详细记录：`/root/dsh-ws1/智能分流面板-发现页2小时移除与30天最近访问-20261228.md`。

## 2026-12-28 00:53 更新（目标选择器两级分类：类型 + 具体项目）

> 后续 01:18 移除引擎拒绝；01:26 又将引擎直连并入 OpenBox 策略组“国内”。以下为 00:53 时点记录。

发现页“设置设备策略 / 设置策略”等弹窗里的目标下拉已从“所有策略、节点组、节点、自动优选、直连平铺在一个长列表”改为两级选择：

1. **目标类型**（一级）：`OpenBox 策略`、`自动优选`、`节点组`、`具体节点`、`引擎直连`。（`引擎拒绝`已移除，旧数据仍兼容显示。）
2. **具体项目**（二级）：
   - `OpenBox 策略`：只列策略名（如“国内（OpenBox 策略）”“国外”等）；
   - `自动优选`：全部节点 + 各订阅；
   - `节点组`：只列节点组名；
   - `具体节点`：按订阅分组列节点；
   - `引擎直连`：无需二级选择。

不同上下文再追加专用类型：

- 设备第二/三层例外：`沿用原策略`；
- 应用目标：`跟随组默认目标`；
- 应用库组默认目标：`不设置（继承父级）`。

同时做了这些去重和说明：

- 去掉原下拉中“国内直连（绕过 OpenBox 代理）”与“直连（引擎内直连）”这类容易混淆的长标签；策略列表只显示名称，`国内` 标为 `国内（OpenBox 策略）`；
- 去掉策略列表中的“当前 default”说明、节点组中的 selector/成员数说明，节点组只列名称，减少噪音；
- `引擎直连` 说明为“由引擎直接出站，不经过 OpenBox 策略”；`OpenBox 策略` 说明为“使用 OpenBox 现有策略（如国内、国外、AI 等）”；
- 目标选择器下方会按当前类型显示一行小字说明（沿用原策略 / 跟随组默认目标 / 不设置 / OpenBox 策略 / 自动优选 / 节点组 / 具体节点 / 引擎直连分别说明语义）；
- 设备弹窗的预设行标为“快捷预设”，避免被理解为与高级目标选项重复；
- 设备弹窗、应用弹窗、分组默认目标弹窗增加“类型 + 具体项目”的说明。

兼容与实现：

- 可见控件变为 `类型 select + 具体项目 select + 说明 + 隐藏目标值`；隐藏目标值仍是原来的 `policy:... / group:... / node:... / auto_all / auto_sub:... / direct / inherit / category`（`reject` 仅作为旧配置兼容值保留），服务端 API 和设备中心规则标签不需要改动。
- 两个可见 select 的变化会同步更新隐藏值，并触发与原单下拉相同的 change 事件，因此既有 preset、例外目标映射、AI 表单、设备分流中心更新逻辑继续生效。
- 修改文件：`public/app.js`、`public/index.html`、`public/style.css`。没有改动后端或数据库；旧数据、现有 20 个设备组例外（15 个沿用原策略 + 5 个策略国外）和 4 条基础策略不受影响。

验证（静态模拟 + 语法）：

- 目标类型下拉选项数量：设备基础 5 类，设备例外 6 类（含沿用原策略），应用 6 类（含跟随组默认目标），分类默认 6 类（含不设置），AI 5 类。
- 生成的策略细节含 `policy:国内`，标签为 `国内（OpenBox 策略）`；输出中不再含“绕过 OpenBox 代理”“引擎内直连”旧标签。
- 类型切换模拟：`policy:国内` → 自动优选 → 自动选到 `auto_all`；改二级为 `auto_sub:...`；切换引擎直连时隐藏二级并写入 `direct`；切回 OpenBox 策略时选到第一个策略；隐藏值事件均按预期触发。
- preset 设置模拟：设置 `direct` / `policy:国外` 后可见类型、二级选择、隐藏值和说明同步更新。
- `node --check public/app.js` 通过；本次是静态前端改动，未重启 smart-proxy、未执行 apply。
- 00:53 时点用户状态：5 条设备策略记录（4 条基础 `policy:国内` + 1 条跟随应用库）、20 个设备应用库组例外（15 个沿原策略 + 5 个策略国外）、0 个设备应用例外；路由 208、DNS 106；`pending=false`、`drift=false`。（最新状态见 2026-12-28 01:34 章节。）
- 前端改前备份：`/mnt/data/smart-proxy/backups/pre-target-picker-20261228-004833/`（`public/app.js`、`public/index.html`、`public/style.css`、`README.md`）。
- 详细记录：`/root/dsh-ws1/智能分流面板-目标选择器分类优化-20261228.md`。

## 2026-12-28 00:32 更新（设备分流中心实时显示每台设备的三级规则）

“设备分流中心”每台设备卡片现在直接展示该设备已设置的三级策略规则，不再只显示应用库组 / 应用例外的数量：

- **① 基础**：显示第一层基础目标（全部国内 / 跟随应用库 / 策略 / 节点组 / 节点 / 自动优选 / 直连 / 拒绝等）。
- **② 应用库组例外**：逐个列出已设置的分类及目标，格式为 `分类名 → 目标`。
- **③ 应用例外**：逐个列出已设置的应用及目标，格式为 `应用名 → 目标`。
- 未设置任何例外的层显示“未设置（可选）”；数量在层标签后显示。
- 已设置的例外里，`沿用原策略` 会显示为“沿用原策略”，鼠标悬停可看到当前解析目标（如“沿用该应用当前目标：跟随策略 国外”、“沿用组内各应用当前目标：跟随策略 国外×8…”）；应用例外悬停还会显示所属分类。
- 停用的设备例外仍会列出，并标记“（已停用）”。
- 这些规则包含尚未应用的修改；保存第一层 / 添加 / 删除设备后，设备分流中心会自动重新加载；保存、更新或删除二、三层例外时，前端会立即更新当前设备的内存数据并重绘设备分流中心。应用库目标改变后（例如“沿用原策略”的解析结果变化），重新加载 catalog 后标签与悬停解析也会更新，无需整页刷新。
- 新增轻量样式 `.device-rule-list / .device-rule-row / .device-rule-chips`，规则以可换行的徽标显示。

实现与验证：

- 修改前端渲染：`renderManagedDevices` 增加三级规则行，新增 `deviceRuleChip` / `deviceRuleChips` / `deviceRuleTargetDetail`；数据源为现有 `S.discovery.devices[].policy / groupPolicies / itemPolicies`，不需要改后端或数据库。
- 静态渲染模拟测试通过：模拟一台设备，`policy` 基础 `全部国内`，组例外 `测试分类 → 沿用原策略`，应用例外 `测试应用1 → 直连`、`测试应用2 → 沿用原策略`；检查到所有规则徽标、目标解析 title、层计数；同时验证了第二、三层未勾选时目标设置 / 保存按钮隐藏，勾选后显示，逐项模式只显示逐项目标行。
- `node --check public/app.js` 通过；未重启 smart-proxy（本功能为静态前端改动）。
- 当前 `pending=false`、`drift=false`、0 台设备策略、路由 60 / DNS 45；当前已应用状态仍为用户 `2026-12-27T16:16:13Z` 应用的状态；DSH 未执行 apply。
- 前端改前备份：`/mnt/data/smart-proxy/backups/pre-device-rules-center-20261228-003147/`（`public/app.js`、`public/style.css`、`README.md`）。
- 详细记录：`/root/dsh-ws1/智能分流面板-设备分流中心规则展示-20261228.md`。

## 2026-12-28 00:29 更新（设备第二/三层明确为可选 + 分流权级收敛为 3 个主层）

### 1. 设备第二/三层不再呈现为必填

- 设备弹窗标题改为“设备策略（基础 + 可选例外）”，第二层标题为“应用库组例外（可选）”，第三层标题为“应用库例外（可选）”。
- 只有先勾选应用库组 / 应用，才显示本层的目标设置和本层保存按钮；没有勾选时这些控件隐藏，不显示“必填”提示，也不会阻止第一层保存。
- 已勾选但尚未点本层保存时，保存第一层或关闭弹窗不会自动保存这些未提交的勾选（页面提示已写明）；请先点本层保存。
- 添加设备：按钮改为“添加设备”，提示改为“基础策略默认全部国内，第二、三层例外可选，可直接关闭弹窗”；设备列表按钮改为“设置设备策略”，概览和设备分流中心改用“可选应用库组例外/可选应用库例外”的表述。
- 已验证仅第一层保存：临时设备登记后不创建任何组/应用例外，`devicePolicies=1`、`deviceGroupPolicies=0`、`deviceItemPolicies=0`，`/api/preview?validate=1` 通过，设备只有基础规则。

### 2. 分流权级显示从 8 个并列层收敛为 3 个主层

完整内部执行顺序没有改变（避免改变已有路由语义），但界面不再把 8 个层级平铺给用户：

1. **覆盖层**：全局强制 > 设备应用例外 > 设备应用库组例外（设备二、三层可选）
2. **基础层**：GitHub 专用兜底 > 设备基础策略
3. **应用库层**：显式应用 > 应用库组 / 聚合规则 > 自动归集

- 概览“分流生效权级”默认只显示这 3 个主层；`precedenceBands` 由 `lib/overlay.mjs` 从原有 `precedenceLayers` 自动归并，主层内的 8 个子步骤保留在可展开的“查看系统自动子顺序”中。
- 主层之间固定顺序；主层内部由系统按内置子顺序和同层 priority 自动处理，用户不需要手工调整层间优先级。
- 设备弹窗、应用库弹窗、概览卡片中的长链说明已改为引用这 3 个主层；设备弹窗只保留“本设备内第三层 > 第二层 > 第一层”的局部说明。
- `summary.precedenceBands` 字段新增；旧的 `summary.precedenceLayers` 继续保留用于详细子顺序与兼容。

验证：

- 重启 smart-proxy 后 `/api/state`：`pending=false`、`drift=false`、`errors=[]`、`warnings=[]`、`precedenceBands` 为 3 个主层（覆盖层 / 基础层 / 应用库层），当前无设备策略时主层如下：覆盖层 0、基础层 1（GitHub）、应用库层 101 个启用应用。
- 临时设备 `192.168.1.253 / 02:aa:bb:cc:dd:ee` 只保存基础 `policy:国内`：`dp=1`、`dg=0`、`di=0`、设备规则 2 条、路由 61、DNS 46；`/api/preview?validate=1` 通过，无错误/提示；清理后恢复 `pending=false`、0 设备策略、路由 60 / DNS 45。
- DSH 未执行 apply；当前已应用状态仍为用户 `2026-12-27T16:16:13Z` 应用的状态（0 台设备策略）。
- 备份：`/mnt/data/smart-proxy/backups/pre-device-optional-3band-20261228-002712/`（改前代码 + `data.db.consistent`，当前 0 台设备策略）。
- 详细记录：`/root/dsh-ws1/智能分流面板-设备可选层级与三级主层级-20261228.md`。

## 2026-12-28 00:22 更新（应用库组默认目标：分类一个目标，应用可覆盖）

应用库分类现在可以设置**组默认目标**，应用库条目可以设置“跟随应用库组默认目标”，形成“分类一个目标，应用再覆盖”的层级：

- 应用库分类表新增 `target_mode` / `target_value` / `target_subscription`：
  - 分类自身未设置默认目标时，继承父分类的默认目标；
  - 子分类设置自己的默认目标后覆盖父分类；
  - 顶级分类“不设置”表示没有默认目标。
  - 组默认目标支持策略、节点组、具体节点、直连、拒绝、自动优选（全部 / 按订阅）；不支持再次“跟随组默认”或设备“沿用原策略”。
- 应用库条目新增目标模式 `target_mode=category`（界面显示“跟随应用库组默认目标”）：
  - 解析时取该应用所在分类当前生效的组默认目标（含父分类继承）；
  - 应用仍可设置具体目标来覆盖组默认目标；
  - 已有应用不会自动改目标，仍保留各自现有目标；“跟随组默认”是显式选择；
  - 如果当前分类（含父分类）没有组默认目标，保存 `category` 模式会被拒绝；
  - 新建应用时，如果所在分类已有组默认目标，目标下拉默认预选“跟随应用库组默认目标”；手动选择具体目标仍可覆盖。

界面：

- 应用库选中分类 / 子分组后，“当前分组”行新增 **🎯 组默认目标** 按钮和“组默认：…”徽标（显示继承来源）；按钮打开组默认目标弹窗。
- 弹窗显示当前生效目标、本分组含子分组的已启用应用数、当前已有多少应用跟随组默认；可设置目标或选择“不设置（继承父分组 / 无默认）”。
- 弹窗提供复选框：保存时同时把本分组（含子分组）的**已启用应用**改为“跟随应用库组默认目标”（会覆盖它们原有具体目标；子分组已有自己的组默认时仍用子分组默认），保存前二次确认。
- 应用编辑弹窗的“分流目标”新增“跟随应用库组默认目标”；应用库条目卡片 / 批量迁移 / 设备弹窗中的应用列表会显示解析后的目标标签，如“跟随组默认（跟随策略 国外）”。

API / 校验：

- `POST /api/categories`、`PATCH /api/categories/<id>` 接受并校验 `target_mode` / `target_value` / `target_subscription`；`PATCH` 还接受 `apply_to_items: true`，只更新该分类及子分组内 `enabled=1` 的应用。
- `GET /api/catalog` 返回分类的目标字段（分类列表随 catalog 下发）。
- 若清除某个默认目标会让仍在跟随它的应用失去目标，`PATCH` 返回 400（错误 `category-default-in-use`）；删除分类时，如果分类及子分组内还有 `target_mode=category` 的应用，返回 400；批量迁移中目标分组没有可用组默认目标时，返回 400（`category-default-missing`）。
- `/api/items` 的 `target_mode` 新增 `category`；保存时会检查当前分类及父分类是否有组默认目标。
- 全局应用库编译、自动优选组需求、按需节点需求和设备“沿用原策略”解析都使用同一个有效组默认目标解析器；应用自身的权级 / priority / 匹配顺序不变，组默认目标只决定目标，不改变规则优先级。
- 分类目标改动属于路由目标改动，需要点击“应用更改”；仅名称 / 图标 / 排序等分类属性改动仍不需要应用。

验证（临时分类 / 应用 / 设备，均已清理）：

- 在组默认目标为空时创建 `target_mode=category` 的应用：400，提示“当前分组及其父分组还没有设置组默认目标”。
- 父分类默认 `policy:国外`：父分类中跟随组默认的应用路由到 `国外`，显式直连应用保持 `直连`；子分类无自己的默认目标时，其跟随组默认应用也到 `国外`；给子分类设置 `policy:Games` 后，子应用改到 `Games`。
- 清除子分类默认目标（父分类仍有默认）成功并继承父分类；清除父分类默认目标被拒绝（2 个应用中依赖）；删除父分类被拒绝（依赖应用）；把依赖应用批量迁移到无默认目标的分类被拒绝。
- 对父分类执行 `apply_to_items: true`：返回 `applied=3`，分类及子分类中三个已启用测试应用全部改为 `category` 模式；预览中父分类应用走 `国外`，子分类应用走 `Games`。
- 设备“沿用原策略”解析跟随组默认的子应用：预览正确路由到 `Games`。
- 组默认目标设为自动优选（NiceCloud 订阅）时，预览生成 `SP-自动-NiceCloud` 并正确路由，不需要额外手工配置自动组。
- 多次 `/api/preview?validate=1` 均为 `errors=[]`、`warnings=[]`。
- 清理后：没有测试分类、测试应用、测试设备；分类默认目标 0 个、`target_mode=category` 的应用 0 个；`pending=false`、`drift=false`。当前用户已应用状态为 **0 个设备策略**（用户于 `2026-12-27T16:16:13Z` 应用，原有 2 台设备策略已由用户移除），路由 60 / DNS 45；DSH 未执行 apply。
- 备份：`/mnt/data/smart-proxy/backups/pre-category-defaults-20261228-001530/`（改前代码 + `data.db.consistent`；该备份中的设备策略为移除前的 2 条，供代码/数据回滚参考，不代表当前已应用状态）。
- 详细记录：`/root/dsh-ws1/智能分流面板-应用库组默认目标-20261228.md`。

## 2026-12-28 00:12 更新（设备第二/三层例外目标：沿用原策略 + 逐项/统一设置）

设备三层弹窗的第二层（应用库组例外）和第三层（应用库例外）现在支持三种目标设置方式：

1. **统一目标**：多选应用库组 / 应用库后，给所有已选项使用同一个目标（原有方式）。
2. **逐项设置**：勾选“逐项设置”后，每个已选项单独选择目标；下方会列出每个已选项当前的目标。
3. **沿用原策略**：目标下拉中的 `沿用原策略（应用库 / 应用组当前设置）`（`target_mode=inherit`）：
   - 应用库项：动态跟随该条目当前的目标（策略 / 节点组 / 节点 / 直连 / 拒绝 / 自动优选，含订阅）；
   - 应用库组：按组内每个启用应用各自当前的目标生效（组内混合目标也可以）；
   - 以后修改应用库的目标，设备例外会跟着变化，不需要重新保存设备例外；
   - 合并时仍保留应用库的权级/priority 顺序；第三层已覆盖的应用不进入第二层组例外；沿用原策略结果与设备基础策略相同时也算合法（具体目标仍不能与基础策略相同）。

界面与 API：

- 第二、三层各有“逐项设置”复选框；逐项模式下隐藏统一目标下拉，目标列表逐项显示应用库/应用库组当前目标摘要和独立目标下拉；取消逐项即可恢复统一目标。
- 已有例外行改为“目标下拉 + 更新”按钮，可直接修改目标；删除按钮保留。
- 目标下拉同时包含所有 OpenBox 策略、节点组、具体节点、自动优选（全部/按订阅）以及“沿用原策略”。
- `target_mode=inherit` 已加入 `/api/device-item-policies`、`/api/device-group-policies` 许可；配置中的 `target_value`/`target_subscription` 置空。
- 批量接口新增可选的逐项目标映射：
  - `POST /api/device-group-policies/bulk`：`targets: { "<category_id>": {target_mode, target_value, target_subscription} }`
  - `POST /api/device-item-policies/bulk`：`targets: { "<item_id>": {target_mode, target_value, target_subscription} }`
  - 某 id 没有 `targets` 条目时回退到请求顶层的统一目标；旧的只传顶层目标的请求兼容。
- `lib/overlay.mjs` 新增统一目标解析器；`inherit` 在设备条目例外中解析对应应用库目标，在设备组例外中把组内条目按各自目标展开并排序（第三层覆盖项排除）。

验证（临时测试设备，已清理）：

- 以测试设备 `192.168.1.253 / 02:aa:bb:cc:dd:ee`、基础 `policy:国内` 测试：批量接口的 `targets` 映射成功写入 Telegram=`inherit`、YouTube=`direct`；应用库组 `overseas-apps` 以 `inherit` 写入。
- `/api/preview?validate=1`：`ok=true`、`validation.ok=true`、`errors=[]`、`warnings=[]`；测试设备相关规则为 35 条，Telegram 继承后走 `policy:国外`，YouTube 走 `直连`，组内 Steam 继承为 `policy:Games`、Messenger 等继承为 `policy:国外`，说明组内混合目标按每个应用各自原策略展开。
- 清理测试设备后：`pending=false`、`drift=false`、设备基础策略 2 条（用户既有设备）、设备组/应用例外 0、应用库规则段 19、路由 62、DNS 47，未执行 apply。（随后用户在 `2026-12-27T16:16:13Z` 应用时移除了这两台设备的策略；当前状态见 2026-12-28 00:22 章节。）
- 备份：`/mnt/data/smart-proxy/backups/pre-inherit-targets-20261228-000717/`（改前代码 + `data.db.consistent`）。
- 详细记录：`/root/dsh-ws1/智能分流面板-设备例外目标个人化-20261228.md`。

## 2026-12-28 00:05 更新（仅保留 GitHub 专用兜底，删除通用总兜底）

- **UI**：顶部页签“兜底策略”改名 **“GitHub 兜底”**；删除“总兜底：未命中应用库 / 策略的流量”卡片、启停按钮和策略说明；保留 GitHub 专用兜底、方案测速/切换、当前映射和下载镜像参考。
- **API**：删除 `POST /api/fallback/general`（现返回 404）；`GET /api/fallback` 现在只返回 `{ ok, github }`，不再包含 `general`。GitHub 相关 API 保持不变。
- **规则生成**：`lib/overlay.mjs` 删除 `fallback_direct` 的通用兜底插入逻辑，不再生成“未匹配流量 → 国内/直连”的无条件路由/DNS 规则。GitHub 专用兜底与当前其他面板规则不受影响。
- **配置**：删除 settings 中的 `fallback_direct` 配置项；代码不再读取它。未命中应用库/设备策略的流量现在直接按 OpenBox 原有策略处理（当前基座 final 为“其他”）。
- **权级**：生效权级链最后不再有“总兜底”层。当前权威权级（高 → 低）：
  1. 全局强制条目
  2. 设备应用库例外
  3. 设备应用库组例外
  4. GitHub 专用兜底（如启用）
  5. 设备基础策略
  6. 应用库显式应用
  7. 应用库组/聚合规则
  8. 自动归集
  更前置的局域网/私网直连、回环保护、CN IPv4 直连旁路仍由 OpenBox/防火墙层负责。
- **验证**：重启 smart-proxy 后 `/api/state`：`pending=false`、`drift=false`、`errors=[]`、`warnings=[]`；规则段 19、路由 62、DNS 47（与删除前一致，说明只是移除未启用的通用兜底能力）；`precedenceLayers` 已无“总兜底”；`/api/fallback` 无 `general`；`/api/fallback/general` 返回 404；当前 GitHub 方案/映射未变（最近一次 GitHub 刷新仍在 6 小时周期内，本次重启未触发刷新）。
- **备份**：`/mnt/data/smart-proxy/backups/pre-github-only-fallback-20261227-235947/`（改前代码、README、`data.db.consistent`）。
- **详细记录**：`/root/dsh-ws1/智能分流面板-仅保留GitHub兜底-20261228.md`。

## 2026-12-27 23:57 更新（应用库冲突审计 + 分流权级统一）

### 1. 生效权级（2026-12-27 23:57 时点；当前以 2026-12-28 00:29 章节为准）

1. **全局强制条目**：应用库中勾选“全局强制”的条目（`force_global=1`）
2. **设备应用库例外**：每台设备第三层
3. **设备应用库组例外**：每台设备第二层
4. **GitHub 专用兜底**：GitHub 专用路由（经 Github 代理组，如启用）
5. **设备基础策略**：每台设备第一层
6. **应用库显式应用**：`kind=app`；同层 `priority` 数值越小越先
7. **应用库组 / 聚合规则**：`kind=ranking`；同层 `priority` 数值越小越先
8. **自动归集**：`kind=auto-collect`；始终最低

（2026-12-28 起通用“总兜底”层已删除，见上一章节；未命中流量按 OpenBox 原有策略处理。）

更前置的 OpenBox / 防火墙层（不受本面板应用库规则覆盖）：局域网/私网直连、回环保护、CN IPv4 直连旁路。

- `priority` 现在只比较**同一权级内**的顺序；跨权级之间数字大小不改变先后。
- 设备三层：第三层例外 > 第二层例外 > 设备基础策略；全局强制优先于设备三层。
- GitHub 专用兜底位于“设备应用库组例外之后、设备基础策略之前”：显式设备例外可覆盖它，但通用设备基础策略不会破坏它的 GitHub DNS 加速映射。
- 设备应用库例外的内部顺序改为与所属应用库条目一致（权级 → priority → 名称），不再按 `item_id`。
- 未添加设备、或基础策略为“跟随应用库”的设备，继续按应用库规则运行。

### 2. 审计发现与已修复项

- **排行榜/聚合规则曾覆盖显式应用**：`境外知识学术`、`境外网购 排行`、`境外APP排行`、`境外成人情趣` 原来是 `kind=app`，priority 为 `0/0/1/2`，排在最前。其中 `境外APP排行` 里的 Telegram / YouTube / Steam / Netflix / Facebook / Instagram / X / PayPal / Disney+ 等域名覆盖了“常用境外应用”的显式条目，`geosite-youtube/steam/netflix` 也被部分覆盖。现已改为 `kind=ranking`，priority 改为 `200/200/201/202`，保留原相对顺序；显式应用优先，排行榜作为未命中显式应用时的兜底。
- **priority 失真**：原实现只按目标 outbound 合并规则组，同目标后续条目会被提升到第一个条目的位置（例如 priority 10 的 Telegram 会把 priority 100 的 Disney+ 提前）。现按“权级 + 目标 + 层内优先级”分段；应用库规则从 13 个合并目标显示为 19 个有效规则段（唯一目标仍 13 个）。
- **Telegram IP 条目无效**：9 个“未定义IP归集”里的 `app` IP 条目（`91.108.56.177/179`、`149.154.166.120`、`149.154.167.41/43/51/223`、`149.154.175.55/59`）目标为 `policy:国内`、priority 100，但被 Telegram 的 `geoip=telegram`（priority 10，目标 `policy:国外`）完全覆盖。已将这 9 条**停用**并保留备注；同时删除 3 条系统 `auto-collect` 重复项：`dynv6.com`、`singgcdn.singgnetworkcdn.com`（均已有显式 app 条目）和 `91.108.56.186`（Telegram geoip 覆盖的直连归集项）。实际路由不变，只是不再保留无效规则。
- **发现页索引**：`lib/discovery.mjs` 以前只展开 geosite、不使用 geoip；按“最具体优先”而不是实际权级/priority 选 owner；已停用条目也参与；显式规则和 geosite 展开分两批写入导致优先级错位。现已：同时展开 geosite + geoip、只使用启用条目、与 overlay 相同的“权级 → priority → 名称”顺序处理、匹配时先比权级/priority 再比精确度；索引缓存版本升到 3。实测 Telegram IP 现在识别为 Telegram，`www.youtube.com` 识别为 YouTube，索引重建 101 个启用条目且无警告。
- **规则格式**：`156.238.126.65` 的 `ipCidr` 规则规范为 `156.238.126.65/32`。
- 已复核其余跨目标重叠：当前剩余的重叠主要是显式应用 vs 排行榜（显式应用优先）以及排行榜之间的有意顺序；没有其他“完全被更早规则覆盖”的条目。

### 3. 界面 / API 表述

- 应用编辑弹窗新增“规则权级”选择：显式应用（默认）/ 应用库组·聚合规则 / 自动归集（系统）；“优先级”改为“层内优先级（越小越先）”；“全局强制”说明明确为最高权级。
- 应用库卡片显示权级徽标和层内优先级；概览页的统计项改为“应用库规则段”并新增“层内优先级/应用”等列，表格按实际生成顺序显示。
- 应用库、设备分流中心、概览页均显示统一的“分流生效权级”链，并带当前各层数量；设备弹窗也补了完整权级说明。
- `POST/PUT /api/items` 的 `kind` 现校验为 `app` / `ranking` / `auto-collect`；摘要新增 `precedenceLayers`、`targetGroupsUnique`、`targetGroupsList[].tier/tierLabel/priority/itemNames`。
- `force_global` 仍为最高层，并优先于 GitHub 专用兜底；`priority` 只在同层内生效。

### 4. 当前状态与验证

- 当前条目：总 110（原 113，删除 3 条 auto-collect），启用 101 = 81 显式应用 + 4 应用库组/聚合 + 16 自动归集；停用 9 条（都是被 Telegram geoip 覆盖的旧 IP 条目）。
- 当前设备：2 条设备基础策略（`192.168.1.221` Redmi-K50-Pro / `192.168.1.188` 华为手机-HBN-AL00，均为 `policy:国内`），无设备应用例外。
- `/api/preview?validate=1`：`ok=true`、`validation.ok=true`、`errors=[]`、`warnings=[]`；当前摘要为规则段 19、唯一目标 13、路由规则 62、DNS 规则 47。
- 用户侧随后已手动 apply 本次优化：**快照 #136**（`2026-12-27T15:47:10.266Z`，62 条路由 / 47 条 DNS，`overlay-applied` 完成于 `15:47:10.281Z`）；当前 `pending=false`、`drift=false`。已核对运行中的 `config.json`：9 条被停用的 Telegram IP 规则不再存在；GitHub 兜底索引 10 在设备基础规则索引 12 之前；显式 YouTube 规则索引 18 在 `境外APP排行` 索引 66 之前。**DSH 自身没有调用 apply**。
- 完整审计记录与行级验证：`/root/dsh-ws1/智能分流面板-应用库冲突审计与权级统一-20261227.md`。

### 5. 剩余风险 / 未自动更改

- `MyDouyin`（目标国内）使用 `domainSuffix=pages.dev`，范围远大于名称本身；新建分类 `Mydouyin懂片帝/小果影视` 目前为空，建议确认是否改为精确域名或保留。
- 排行榜仍位于 OpenBox 基线策略之上：`境外APP排行` 仍含 `google.com`、`tiktok.com` 等，当前没有显式 Google/TikTok 应用，所以这些域名仍会走 `下载-香港`；若要交回 OpenBox 的 Google/TikTok 策略，需要添加显式应用或从排行榜删除这些域名。
- 9 条 Telegram IP 条目是保留审阅的停用项；若以后移除/修改 Telegram geoip 规则，需重新评估。
- 局域网/私网直连、回环保护、CN IPv4 直连旁路仍在面板规则之前，应用库规则无法覆盖。

### 6. 备份

- 数据迁移前一致性 DB 快照（同目录也保存了迁移前代码，但代码中已含本次权级改动）：`/mnt/data/smart-proxy/backups/pre-precedence-20261227-234440/data.db.consistent`（`quick_check=ok`）。
- 设备三层功能上线前的旧代码/DB：`/mnt/data/smart-proxy/backups/pre-device-layers-20261227-232624/`。若只回退本次权级/索引改动，请按本章节说明逐项回退（本次代码回滚并非由上述新目录完整覆盖）；若整体回退设备三层 + 本次改动，可使用旧备份并用旧代码恢复。

## 2026-12-27 23:32 更新（设备三层策略：设备 / 局域网 IP 起点 + 全机基础 + 应用库组 / 应用库例外多选）

### 1. 设备入口：先添加设备与局域网 IPv4

- 发现页顶部新增 **“设备分流中心”** 卡片和 **“添加设备”** 按钮。输入设备名称（可选）与局域网 IPv4（必填，仅支持 `10/8`、`172.16/12`、`192.168/16`）即可登记设备；MAC 可从 DHCP lease / ARP 自动识别，也可手填。
- 添加时如果发现页已识别到同一 IP/MAC，会合并到原设备标识，避免出现两台重复设备；同时把发现到的 IPv6 源地址一起写入。
- 登记即写入 `device_policies`，第一层基础策略默认为 **`policy:国内`（界面显示“全部国内”）**；已有基础策略会保留，不会被添加动作覆盖。
- 当前统计窗口没有流量的已添加设备也会出现在设备列表和“设备分流中心”中（标记“无流量记录”），因此设备管理不依赖最近是否联网。
- 设备策略行同时是“已添加设备”的标记：删除整机策略会级联删除该设备的第二、三层例外（`device_group_policies` / `device_item_policies`）。

### 2. 每台设备三层策略

1. **第一层 · 全机基础策略（1 个）**：按源 IP 覆盖该设备全部流量。默认“全部国内”（OpenBox 策略 `国内`），也可选整机直连、整机代理（国外）、整机拒绝或自定义策略 / 节点组 / 节点 / 自动优选；仍保留“跟随应用库”的旧模式。
2. **第二层 · 应用库组例外（多选）**：弹窗内勾选应用库分类，支持多选后统一设置目标、逐项设置目标，或选“沿用原策略”；选择父分组时会包含其子分组，父组和子组同时选中时更具体的子组优先。
3. **第三层 · 应用库例外（多选）**：弹窗内按搜索勾选具体应用库，支持多选后统一设置目标、逐项设置目标，或选“沿用原策略”。

- 第二、三层每个设备合计最多 **20 个** 例外（界面与服务端都会校验），支持多选；没有强制最少 2 个，方便没有例外时也先保存基础策略。
- 例外目标不能与已保存的设备基础策略相同（前后端都校验）；如果之后把基础策略改成与旧例外相同，列表会显示“与基础策略相同”提示，但不会自动删数据。
- 规则优先级（面板内，现已按 2026-12-27 23:57 章节统一；通用总兜底已于 2026-12-28 删除）：**全局强制条目 > 设备应用库例外 > 设备应用库组例外 > GitHub 专用兜底（如启用）> 设备整机基础策略 > 应用库显式应用 > 应用库组/聚合规则 > 自动归集**。
- “全部国内”基础策略生效时，该设备的应用库全局规则不再参与分流，只有第二、三层例外使用不同目标；未添加设备仍按原来的应用库全局规则运行。
- 组例外展开时，已经把应用放进第三层设备应用例外的应用不会再进入组规则，避免重复与冲突；代理类目标同样会生成 UDP/443 拒绝和源 IP 对齐的 DNS 规则。
- 设备 IP 变化后仍需重新保存，建议在路由器 DHCP 中做静态绑定。

### 3. 新增 / 变更 API

- `POST /api/devices/register`：`{name?, ip, mac?}`，登记设备并创建/保留基础策略。
- `GET /api/device-group-policies[?device_key=...]`
- `POST /api/device-group-policies/bulk`：`{device_key, category_ids:[...], sources, macs, target_mode, target_value, target_subscription, device_name}`
- `DELETE /api/device-group-policies?device_key=...&category_id=...`
- `POST /api/device-item-policies/bulk`：`{device_key, item_ids:[...], sources, macs, target_mode, target_value, target_subscription, device_name}`
- 以上写操作仍要求登录会话与 `X-SPLM: 1`；`GET/PUT/DELETE /api/device-item-policies`、`device-policies` 旧接口继续兼容。
- 新表：`device_group_policies(device_key, category_id, ...)`，主键 `(device_key, category_id)`；删除分类时会清理该分类的组例外；删除设备基础策略会级联清理该设备所有例外。

### 4. 验证（本次实测）

- 重启 smart-proxy 后 `/api/state`：`pending=false`、`drift=false`、`errors=[]`、`warnings=[]`；`/api/preview?validate=1` 通过，**没有执行 apply**，`lastApplyAt` 仍为 `2026-12-27T15:14:23.643Z`。
- 用测试设备 `192.168.1.253 / 02:11:22:33:44:55` 实测：添加后基础为 `policy:国内`，`/api/devices` 能返回“无流量记录”的已添加设备；加入 2 个应用库组例外（候选多选）+ 2 个应用库例外（多选）后，预览统计为 `devicePolicies=1`、`deviceGroupPolicies=2`、`deviceItemPolicies=2`、`deviceRules=2`、`deviceGroupRules=9`、`deviceItemRules=11`，`sing-box check` 返回 `ok`。
- 顺序核验：设备基础规则前依次为应用库例外、应用库组例外；组例外中已排除同时被第三层覆盖的 Telegram / Netflix 规则。
- 同目标校验：基础 `policy:国内` 时提交同目标例外返回 400“例外目标不能与设备基础策略相同”；容量校验：第 21 个例外返回 400“每个设备最多 20 个…”。
- 清理测试设备后：三张设备策略表均为 0，路由规则回到 40、DNS 规则回到 33；**整个验证过程 DSH 未执行 apply、未重启 OpenBox**。
- 说明：验证期间 smart-proxy 重启触发了一次到期的 GitHub 专用兜底自动刷新（`github_accel_hosts` 更新，属于既有后台功能），面板一度显示 `pending=true`；随后用户侧在面板手动应用了一次（快照 #133，`2026-12-27T15:33:19.720Z`，规则 40 / DNS 33），当前 `pending=false`、`drift=false`。已核验该 apply 快照不包含测试设备 `192.168.1.253`（测试数据当时已清理；嵌套组测试也与该快照无交集）。

### 5. 备份与回滚

- 代码/DB 备份：`/mnt/data/smart-proxy/backups/pre-device-layers-20261227-232624/`
  - `server.mjs`、`lib/{db,overlay,discovery}.mjs`、`public/{app.js,index.html,style.css}`、`README.md` 改前版本；
  - `data.db.consistent`：通过 SQLite `VACUUM INTO` 生成的一致性快照（`quick_check=ok`）。
- 回滚：把上述文件覆盖回 `/mnt/data/smart-proxy/` 对应路径后重启 smart-proxy；`device_group_policies` 新表即使保留也不会被旧代码读取。若要恢复验证前数据库，用 `data.db.consistent` 覆盖 `data.db`（需先停 smart-proxy，并清理 `data.db-wal` / `data.db-shm`）。
- 快速停用：删除设备基础策略会级联清空该设备三层策略；不想启用“全部国内”时，可把第一层基础策略保存为“跟随应用库”，或在发现页设备分流中心移除设备。

## 2026-12-27 19:05 新增（发现页未识别项自动归集 + 每月 AI 策略分配）

### 1. 发现页未识别 IP / 域名自动归集

- 发现页 168 小时统计中的 **未识别 IP / 域名** 会自动写入两个分组：
  - IP → `未定义IP归集`（`ipCidr` `/32` 或 `/128`）
  - 域名 → `未定义域名归集`（精确 `domain` 规则）
- 默认目标：`target_mode=policy` / `target_value=国内`，即跟随 OpenBox 策略组「国内」（该组当前默认成员为直连）；优先级 `9000`、`kind=auto-collect`。2026-12-28 01:26 起已把原先的 `direct` 合并到国内策略组。
- **只在确实未命中任何应用分组 / 域名 / IP / 自定义策略时归集**：归集前再用当前识别索引 `matchHost()` 复核；已命中、重复、私有/保留 IP（含 fake-IP）、`.local/.lan` 等本地域名、非法主机名都会跳过。
- **低优先级保证**：`lib/overlay.mjs` 把 `kind=auto-collect` 的条目单独成组并排到最后（即使它们与普通条目共用 `国内` 策略组目标），因此显式应用、设备策略、设备应用例外、强制全局和自定义规则始终优先；不会出现自动归集的安全兜底覆盖显式代理规则的情况。
- 触发：发现页 168h 刷新后异步归集；另有 15 分钟定时器（启动后 60 秒先跑一次）。
- 自动归集只写条目、不自动应用路由；它不会改变当前已应用的数据面。当前默认目标改为跟随 OpenBox 策略组「国内」（当前默认直连），需要在面板应用后生效。
- 其他引擎（OpenClash / PassWall / ShadowSocksR Plus+）仍通过各自的“导入当前规则”按钮生成规则；导入时会按各引擎对 `policy:国内` 目标的映射处理归集条目和显式规则。它们当前未启用，本功能不会启动它们；启用前需确认这些引擎对国内策略的目标映射。

### 2. 每月 AI 反查与策略分配

- 默认每月一次：下次运行时间为本地时间 03:00（下次约 30 天后）；调度器每 10 分钟检查一次。**可用内存低于 200 MB 时自动延后**，等下一个满足条件的窗口再跑。
- 对两个归集分组内的 host：
  - IP：`lookupHost` 做 PTR 反查 + DNS 查询日志历史关联；
  - 域名：做 A/AAAA 解析 + DNS 历史关联；
  - 读取当前策略/节点组/节点的实测延迟、节点质量评分、订阅延迟和各订阅可用节点数；
  - 由 DSH AI（与 AI 查询相同的 headless 运行时）从 **现有目标** 中选择：`direct`、`policy:<策略>`、`group:<节点组>`、`node:<节点>`、`auto_sub:<订阅ID>`。它只允许从实际存在的目标里选；`auto_sub` 会在运行时继续按延迟自动选最快节点。
- 安全规则：只采用合法且置信度为 high/medium 的结果；low 置信度只记录为建议、不修改条目；没有把握时保持 `keep`。单次最多处理 300 个 host、每批 18 个；有积压时 6 小时后继续，直到本轮处理完。
- 并发：AI 查询、月度任务与拦截控制面板的季度/半年 AI 任务共用跨进程文件锁 `/tmp/splm-ai-run.lock`，一次只运行一个 DSH 子进程。
- 结果：写入条目目标并标记面板待应用；**AI 任务不会自动 apply / 重启 OpenBox**。有变更时需在面板点“应用更改”。每次运行生成 `/mnt/data/smart-proxy/imports/collection-ai-<时间>.json`，包含反查证据、目标清单、AI 选择与修改项。
- API：
  - `GET /api/collection/status`（或 `/api/auto-collect/status`）
  - `POST /api/collection/run` 立即归集
  - `POST /api/collection/enabled` `{enabled:true|false}`
  - `GET /api/collection-ai/status`、`POST /api/collection-ai/run`（可带 `dryRun:true`、`limit`）、`POST /api/collection-ai/enabled`
  - `GET /api/collection-ai/job/<id>`、`GET /api/collection-ai/report`
- 发现页新增“自动归集与月度 AI 策略”卡片：显示两个归集分组条数、自动归集最近结果、月度 AI 下次运行/上次结果/当前内存、立即归集、立即运行、启停按钮，以及可跳转到两个分组的按钮。
- 代码：`lib/auto-collect.mjs`、`lib/collection-ai.mjs`、`lib/ai-search.mjs`（通用 AI 运行与全局锁）、`lib/overlay.mjs`（归集规则最后分组）、`server.mjs`、`public/app.js`。

### 3. 验证（部署后）

- 服务重启后 `/api/state`：`pending=false`、`drift=false`、`errors=[]`、`warnings=[]`；`/api/preview?validate=1` 通过，未执行 apply。
- 临时数据库副本测试：自动归集成功新增 1 个 IP 与 1 个域名（`ipCidr` /32、精确 `domain`），默认 `direct`、优先级 9000、`kind=auto-collect`；私有 IP、本地域名、非法主机名、重复项均跳过。`matchHost()` 在归集后能识别这些主机。
- 临时数据库副本 + 模拟 AI 任务：处理 76 个 host / 79 个条目，高置信度变更生效、低置信度不生效；报告文件正常生成；显式 Telegram 规则和普通 `直连` 条目同时存在时，自动归集条目的规则仍排在显式规则之后。
- `lib/ai-search.mjs` 通用运行路径用 mock DSH 可执行文件测试：AI 查询、批量 JSON、全局并发锁（第二个任务返回 `ai-busy`）均正常；未在低内存时强行跑真实 DSH AI。
- 真实月度任务按调度在内存 ≥200 MB 时自动执行；手动 `POST /api/collection-ai/run` 若内存不足会返回 503 并给出当前可用内存。

### 4. 备份与回滚

- 代码/DB 备份：`/mnt/data/smart-proxy/backups/pre-auto-collect-20261227-185334/`（含 `server.mjs`、`lib/overlay.mjs` 改前版本、`lib/discovery.mjs`、`lib/ai-search.mjs`、`public/app.js`、`README.md`、`data.db`；另存本次新增的 `auto-collect.after.mjs`、`collection-ai.after.mjs` 以便核对）。
- 本功能不执行任何重启/断网/引擎切换；如需停用自动归集或月度 AI，在发现页卡片点“停用”，或调用对应 enabled API。

## 2026-12-27 00:50 修复（OpenBox 分组/选点同步到三引擎，七组件冲突审计）

- **分组与选点同步**：新增 `lib/engine-groups.mjs`、`POST /api/sync-openbox-groups` 和引擎页“同步到其他三引擎”按钮；当前 OpenBox 的 22 个分组对象（4 个基础组、5 个专用组、13 个策略组）及其默认选点已复制。OpenClash 追加原生 proxy-groups（总计 25 个，含原有 3 个）；PassWall 写入 22 个托管 `_shunt`/`_balancing` 节点（保留成员元数据与默认选点）；SSR 写入一个新的 Clash 格式节点 `obgroups`（24 节点、22 分组、821 条规则）。**不启用、不启动、不修改任何引擎的全局主节点。**
- **PassWall/SSR 限制**：PassWall 不支持 AnyTLS，`下载-香港` 的默认 `香港-01` 回退为可用成员 `香港01`。SSR 经典列表仍只表达代理/直连/拒绝，多策略分组由新增的 Clash 节点承载；该节点当前不在 `global_server` 中，保持未启用状态。
- **优先级 0 错误**：`compile.mjs`、`overlay.mjs`、`discovery.mjs`、`app.js` 曾把 priority 0 当作 100（`|| 100`），导致 `知识-新越美` 实际排在下载之后。已改为仅空值才回退 100，并修正前端表单保存 priority 0 的问题。应用后规则顺序为知识 → 购物 → 下载 → 成人。
- **下载/策略冲突**：`境外网购 TOP30` priority 改为 0；`境外下载 TOP50` 从 179 条减为 172 条，移除由 OpenBox AI 策略承接的 7 个 AI 域名。冲突检测改为仅对同优先级重叠告警（不同优先级视为有意覆写），当前面板 `warnings` 为 0。
- **七组件检查**：只有 OpenBox 数据面运行；OpenClash `enable=0`、PassWall `enabled=0`/`tcp_node=nil`、SSR `global_server=nil`，均无 S 自启链接、无运行进程、无代理 cron；智能分流引擎审计无冲突。隐私/广告拦截面板 health 全通过，OpenBox 重启后 `PRIVACY_DNS`/`PRIVACY_RAW` 仍在。OpenBox 面板仍显示 `pendingRestart`（smart-proxy overlay 不在 OpenBox 面板数据库模型中的预期状态），**不要点 OpenBox 面板的部署/应用**；需要变更时使用本面板安全 apply。
- **已知非阻塞**：OpenBox DNS filter anti-AD 与隐私面板高级库同时启用，属于分层过滤；当前两边白名单均为空，无当前误拦。以后若在隐私面板新增白名单，需同步 OpenBox filter 的 allow，否则可能被 OpenBox 再次拦截。SSR 的 `geosite-tiktok@!cn` 因属性后缀未写入 Clash bundle。规则导入按钮仍使用原 SPLM 映射，本次分组/选点由独立按钮写入，不改写既有 SPLM 规则。
- **验证**：最新同步报告 `/mnt/data/smart-proxy/imports/openbox-groups.json`；smart-proxy apply 快照 #93；state `pending=false`、`drift=false`、`warnings=[]`；TUN 仍为 MTU 1400/gvisor；7891 对 gstatic/google 返回 204；主 DNS 对 `doubleclick.net` 仍 NXDOMAIN，`chatgpt.com`/`amazon.com`/`scholar.google.com` 返回 fake-IP。
- **备份**：`/mnt/data/smart-proxy/backups/openbox-groups-*` 含三引擎配置与 OpenBox 配置；本次代码备份在 `/root/boot-logs/panel-fix-20261227-004752/`。
- **勿回退**：不要把 priority 的回退逻辑改回 `|| 100`；不要启用或启动 OpenClash/PassWall/SSR；不要在 OpenBox 运行期间执行其他代理核心。

## 2026-12-27 00:20 更新（MTU 审计 / Passwall 订阅 / 成人情趣分组）

- **MTU 审计**：OpenBox TUN 保持 MTU=1400；OpenClash 当前 fake-ip（NAT redirect，无 TUN），未受影响，已在其自定义覆写钩子加入“如未来启用 TUN 则强制 tun.mtu=1400”的 SPLM_MTU_GUARD；Passwall/SSR Plus+ 走 redirect/tproxy，无 TUN，不受影响。Passwall `restart()` 已补 OpenBox 互斥守卫。OpenClash/Passwall/SSR/V2Ray 均 disabled、无 S 自启链接，开机只启动 OpenBox。
- **Passwall 订阅**：同一 NiceCloud 订阅在默认 Chrome UA 下返回 HTML 落地页，导致 Passwall 解析失败；UCI 订阅 `passwall.nicecloud` 已设 `user_agent=v2rayN/9.99`（返回 base64 v2ray 链接）、`auto_update=0`、`allowInsecure=1`、过滤“官网/过期时间/剩余流量/QQ群”。成功导入 23 个可用 vless 节点（anytls 节点旧版 Passwall 不支持，已跳过；广告“官网”节点已删除）。Passwall 仍 `enabled=0`、`tcp_node=nil`。
- **成人情趣分组**：OpenBox 新增 selector `成人-日泰土`（日本-IEPL-02、日本-IEPL-01、泰国-01、土耳其-01，默认日本-IEPL-02）。智能分流面板新增分类“境外成人情趣”与应用“境外成人情趣 TOP50”，121 条域名后缀（Similarweb Adult 前 50 + 成人平台/直播/App/CDN + 主要情趣用品电商），目标为 `成人-日泰土`。已应用快照 92，state pending/drift 均 false。当前日本-IEPL-01 节点超时，默认的日本-IEPL-02、泰国-01、土耳其-01 可用。
- **勿回退**：不要恢复 TUN MTU 0/65535，不要把 Passwall 订阅 UA 改回 Chrome，不要启用其他代理引擎。

## 2026-12-26 23:05 修复（重要，勿回退）

- **总兜底已彻底删除**：2026-12-28 起 `fallback_direct` 配置项、UI 按钮/卡片和 overlay 插入逻辑均已删除（此前已设为 `fallback_direct=0`）；未命中应用库/设备策略的流量按 OpenBox 原有策略处理。原“兜底策略 → 总兜底：未匹配流量国内直连”会在 overlay 末尾插入一条**无条件** `route → 国内` 和 `DNS → dns-direct`，位于 OpenBox 基座规则之前，曾导致 Telegram/YouTube/Netflix 等策略不可达；该路径现已不存在。
- **新增“常用境外应用”分类及 10 个显式应用**：Telegram、YouTube、Steam、Messenger、Instagram、Facebook、Netflix、X、PayPal、Disney+（优先级 10–100，目标沿用 国外 / Youtube / Games / Netflix）。PayPal 与 Disney+ 的补充域名不在 `geosite-gfw` 内，必须由本面板显式规则接住。
- **2026-12-26 23:13 追加（节点出口）**：`所有-自动` 选中的 `香港-IEPL-01`（以及 `香港-IEPL-02`）被 YouTube 判定为机器人，移动页面返回 `LOGIN_REQUIRED / Sign in to confirm you’re not a bot`；已把 `Youtube` 和 `国外` 选择器改为 `所有-手动`（当前 `所有-手动=NiceCloud | 日本-IEPL-02`），并持久化到 `openbox/selections` 与 `config.json` 的 selector default。手机/平板 Telegram 新连接也已走日本出口。不要再把这两个选择器切回 `所有-自动`（香港），除非更换订阅或节点。
- **关闭会自动重建基座的定时任务**：OpenBox 面板 `autoRestart`（每日 04:00）、`updates.openbox.auto`（每 7 天 06:00）、`dns.filter.autoUpdate`（每日 01:00）以及 NiceCloud 订阅 `autoUpdate` 已关闭。这些定时任务此前实际处于开启状态，会在无人值守时重建 `config.json`、丢掉本面板叠加；现在由持久化配置保证重启后仍生效。
- **验证结果**：`route.rules=74`、`dns.rules=203`，无“无条件国内直连/直连 DNS”；10 个目标域名在主 DNS(53) 与视频 DNS(5300) 均返回 198.19.x.x fake-IP；7891 混合代理对 10 个站点均返回 200/302；手机 192.168.1.188 实时连接已走 `TUN → 香港-IEPL-01 → 所有-自动`，说明真实 LAN 的 TUN 数据面可用。
- 通用总兜底不要重新实现（`fallback_direct` 已删除），否则 Telegram/YouTube/PayPal 等会再次被无条件直连。
- **2026-12-26 23:26 最终根因（TUN MTU）**：OpenBox `openbox-tun` 接口原 MTU=65535，LAN 客户端 MTU=1500；表现为 TCP 能建立，但 TLS/大包数据回不来，Telegram/YouTube 等一直转圈（百度直连、7891、手机原生客户端均正常）。已将 TUN MTU 持久化为 1400，并将 TUN stack 设为 `gvisor` 做兼容验证。受控 LAN 客户端经 TUN 访问 10 个 App 全部 HTTP 200/302；平板已实时连到 `rr*.googlevideo.com` 视频 CDN。不要恢复 `tun.mtu=0/65535`。
- **2026-12-26 23:33 新增 AI 代理分组**：OpenBox 面板新增 `AI-新越美` selector，成员为 `美国-IEPL-01/02`、`新加坡-IEPL-01/02`、`越南-01`，默认美国；`AI` 策略默认指向该分组。AI 策略补充 20 个境外 AI 服务（ChatGPT/Gemini/Claude/Copilot/Perplexity/Grok/Character.AI/Hugging Face/Poe/Midjourney/Suno/ElevenLabs/Runway/Civitai/JanitorAI/OpenRouter/Meta AI/Mistral/You.com/DeepAI）及 Phind/Pi/Replicate/Fal 的域名规则。`openbox/selections.AI=AI-新越美`，profile 的 AI default 已持久化。移除 Facebook 应用里的 `meta.com` 规则，避免抢占 `ai.meta.com` 的 AI 分流。
- **2026-12-26 23:41 新增境外网购分组**：OpenBox 新增 `网购-新越美` selector（美国-IEPL-01/02、新加坡-IEPL-01/02、越南-01，默认美国）；智能分流面板新增“境外网购”分类和 `境外网购 TOP30` 应用，210 个域名规则指向该分组。OpenBox 面板接口未接受新增政策/前置自定义，实际匹配放在 smart-proxy overlay，目标仍为 OpenBox 分组。新增 `网购-新越美` selection。
- **2026-12-26 23:46 新增境外下载分组**：OpenBox 新增 `下载-香港` selector（香港-01 AnyTLS 默认、香港-IEPL-01/02）；智能分流面板新增“境外下载”分类和 `境外下载 TOP50` 应用，179 个域名规则、优先级 1、指向该分组。下载榜重叠的 ChatGPT/Claude/Gemini/Temu/Amazon 等会因优先级 1 走下载组；如需保留 AI/网购分组，可调低下载应用优先级。
- **2026-12-26 23:51 新增境外知识学术分组**：OpenBox 新增 `知识-新越美` selector（美国-IEPL-01/02、新加坡-IEPL-01/02、越南-01，默认美国）；智能分流面板新增“知识学术”分类和 `境外知识学术 TOP50` 应用，69 个域名规则、优先级 0、指向该分组。优先级 0 会让 Reddit、Google Scholar 等与下载组重叠的知识站点走知识组，下载组仍服务其他 App。

## 应用库清理与 GeoSite 精简策略（2026-12-26 18:14，最新）

- **应用库已清空重建**：删除全部 551 个应用；保留 19 个原有分类/子分组（含 `cn` 下 11 个子分组，应用数 0），并新增顶级分类“海外通用”。当前共 3 个应用、20 个分类。
- **当前仅保留三条优化规则**：
  - `AI 服务（GeoSite）`：`geosite:category-ai-!cn` → `AI-自动`（优先级 10）
  - `影视流媒体（GeoSite）`：`geosite:category-entertainment` → `视频-自动`（优先级 20）
  - `海外通用（GeoSite）`：`geosite:geolocation-!cn` → `所有-自动`（优先级 1000）
- **保留不变的策略**：总兜底国内直连、GitHub 专用直连、设备策略 3 条（摄像头直连、Redmi-K50-Pro 直连、华为平板 follow）、设备 + 应用例外（当前为空）。国内不新增应用，由兜底和基座 CN 规则覆盖。
- **路由结果**：`route.rules` 56 条、DNS 规则 186 条、rule_set 44 个；overlay 11 条路由 + 11 条 DNS；`SP-自动-NiceCloud` 自动组已消失，目标组为 `AI-自动`、`视频-自动`、`所有-自动` 三个原生 URLTest。
- **GeoSite 缓存补充**：为本轮新增 `geosite-category-entertainment.srs`、`geosite-geolocation-!cn.srs`（从 sing-geosite 完整 Geo DB 导出并编译为二进制），`geosite-category-ai-!cn` 复用原有缓存。
- **站点测速（18:14 应用后）**：百度 70ms（国内）、Google 33ms（所有-自动）、OpenAI 340ms（AI-自动）、Telegram 227ms（所有-自动）。
- **删除前备份**：`/root/boot-logs/smart-proxy-apps-cleanup-20261226-180002/`（data.db、config.json、config.json.GOOD、README.md）。
- **已知残留不变**：TUN LAN 数据面问题仍存在（本机走 TUN 访问 `www.dongpian.ai` 超时、混合代理 7891 正常）；当前 MemAvailable 约 168MB，低于 200MB 红线，后续避免重任务。

## 2026-12-26 08:37 深查后的状态（历史，部分计数已被 18:14 清理覆盖）

- **运行配置：TUN**（`tun-in`），OpenBox 内核 PID 11664；监听 7853（DNS）/7891（面板混合入站）/9095（Clash API）。节点 165 个，应用 567 个（20 个分类），目标组 11 个。
- **叠加结果**：36 条路由规则 + 31 条 DNS 规则；总路由 81、总 DNS 206。代理组的 A 查询优先走基座 fake-IP（198.19.0.0/16），国内 A 查询走真实 DNS；`dns.strategy=ipv4_only`。Google 新增 `geosite-google → Google`，Telegram 条目追加 `geoip-telegram`。
- **TUN 与 mwan3 的优先级冲突已处理**：`redirect-firewall-guard.sh` 在 TUN 模式插入 `pref 1999 iif br-lan lookup 2022`，在 redirect 模式移除。该规则排在 mwan3 的 2001/2002 之前，避免 LAN 的 fake-IP 连接被 mwan3 标记后直接送到 WAN、绕过 TUN。`wan-scheduler.sh` 已不再删除 sing-box 的 9001/9002/9003。
- **面板测速（2026-12-26 08:37 连续 3 次）**：百度 79/78/75ms（国内直连）；Google 53/57/64ms；OpenAI 224/237/233ms；Telegram 246/243/247ms。全部有 `via` 链路，面板站点状态不再长期红色。本面板 state 为 **pending=false、drift=false**（lastApplyAt 2026-12-26T00:33:48Z）。
- **订阅自动更新**：NiceCloud、cfnew-node-main、jeoy2026 三项的 `autoUpdate` 均已关闭（面板接口返回 null）；OpenBox 自动重启/自动更新保持关闭。
- **操作约束（重要）**：不要点 Open-Box 面板的“应用/部署”，也不要重启 `openbox-panel` 服务。2026-12-26 08:20 的一次面板服务重启曾把内核配置重建为面板基座并丢掉本面板的 36/31 条叠加；若发生，在本面板点“应用更改/修复漂移”即可重新叠加。Open-Box 面板的 `pendingRestart` 显示 `nodes_and_groups` 是叠加规则不在面板数据库模型中的预期现象，不是故障。
- **已知残留**：① OpenBox 内核仍报 `failed to install nft table inet openbox`（内核缺 `CONFIG_NF_TABLES_SET`，面板入口旁路表无法安装）；② 用 veth/netns 模拟真实 LAN 客户端（关闭 veth offload、fake-IP 正常、TUN RX/TX 有包）时，百度直连 HTTP 200，但经 TUN 的 Google/OpenAI/Telegram HTTPS 在客户端侧仍未完成 TLS 握手；面板站点测速正常。真实局域网客户端的经 TUN 外网访问需要真机复测，或需要内核 nftables set 支持/改用兼容的数据面。
- **发现页实时连接（2026-12-26）**：服务端每 5 秒采样 OpenBox `/api/controller/connections`，把 connection start、首次/最后采样、关闭时间、设备、域名、流量、链路/规则写入 `data.db` 的 `connection_sessions`（保留 168 小时/最近一周）。发现页顶部“实时连接”卡片展示当前活动连接；无活动连接时展示最近 10 条采样会话作为实时预览，完整的“最近 2 小时连接会话（含已结束）”合并到“最近 2 小时连接”卡片。2 小时/一周汇总增加“最近连接 / 最后活动 / 时长 / 当前连接”；各功能区域（实时连接、最近 2 小时、最近一周、未识别、设备与主要访问）各自带筛选框且表头可点击排序；不再有独立的“筛选与排序”卡片。前端实时连接与汇总均每 5 秒自动刷新。
- **兜底策略页签（2026-12-26）**：新增“兜底策略”页签，把原来的“未命中应用库/设备策略的流量绕过所有代理直连”和新的“GitHub 专用兜底”放在同一页。GitHub 兜底对所有终端生效：对 `github.com` 后缀及 GitHub 下载资源域名使用选中的 DNS/IP 方案直连；2026-12-27 23:57 权级统一后，它位于设备应用库组例外之后、设备基础策略之前（全局强制和显式设备例外可覆盖，通用设备基础策略不可）。自动模式按关键域名 TCP 443 平均延迟选择，可在五个方案（GitHub520、ittuann/GitHub-IP-hosts、adoyle-h/GitHub-IP-hosts、合并优选、官方 DNS）之间手动切换。当前选中的是“合并优选”，86 个 GitHub 域名映射写入 OpenBox 的 `ob-gh-accel` hosts DNS 服务；GitHub 子域 DNS 走 `dns-direct`。同时保留 ghproxy 下载镜像的可用性参考，但透明路径只能做 DNS/IP 直连，不能改写 HTTPS URL。（2026-12-28 09:55 更新：GitHub 兜底已改为经 Github 代理组 + dns-proxy 远程解析，不再使用 `ob-gh-accel` hosts DNS；详见顶部 09:55 更新。）
- 本次详细报告：`/root/dsh-ws1/OpenBox网络状态深查-TUN与mwan3冲突修复-20261226.md`。

## 已实现

- **应用库**：支持 `domain` / `domainSuffix` / `domainKeyword` / `ipCidr` / `port` / `geosite` / `geoip` / `ruleset`，按“显式应用 / 应用库组·聚合 / 自动归集”权级和层内优先级排序，支持启用/停用、分类筛选、搜索；分组支持新增、重命名、删除（可迁移直属应用、子分组升级）及勾选批量迁移应用到其他分组。当前条目/分类数量与权级以 2026-12-27 23:57 章节为准。
- **分流目标（应用库组默认 + 每个应用可覆盖）**：
  - 目标选择采用“类型 + 具体项目”两级（OpenBox 策略 / 自动优选 / 节点组 / 具体节点，按上下文追加沿用原策略、跟随组默认目标、不设置），避免长列表和相似选项重复；详见 2026-12-28 00:53、01:18 与 01:26 章节。
  - 应用库分类可设置组默认目标（父分类继承、子分类覆盖）；应用条目可选“跟随应用库组默认目标”，也可用具体目标覆盖；新建应用在已有组默认的分类中默认选中跟随组默认；分类弹窗可选择把组内已启用应用批量改为跟随组默认。
  - 跟随 OpenBox 现有策略（AI、Youtube、Netflix、TikTok、Github、Games、国外、国内、Speed、其它等）
  - 节点组（现有 selector）
  - 具体节点（按订阅手动指定，**按需加载**）
  - 自动优选：全部节点或单个订阅，按 URLTest 延迟自动选择
  - 旧的 `direct` / `reject` 仅旧配置兼容，不再提供新建入口
- **发现**：读取 OpenBox 最近一周（7×24 小时）的设备/域名流量统计，按库和 OpenBox 策略分类；每 5 秒采样的“当前活动连接”只显示活动连接，不再展示已结束会话；另有“最近一周连接”汇总；设备与主要访问改为设备卡片（近 7 天主要访问 + 30 天采样会话入口）；未识别域名 / IP 自动归集到 `未定义IP归集` / `未定义域名归集`（仍可手动加入库），默认跟随 OpenBox 策略组“国内”（当前默认直连）且低优先级；每台设备可设置整机覆盖策略。
- **自动归集 / 月度 AI**：发现页未识别项按 IP / 域名自动归集，默认跟随 OpenBox 策略组“国内”（当前默认直连）；每月由 AI 结合 PTR/DNS 反查、订阅/节点延迟与质量评分，从现有目标中重新分配策略；低置信度不改、不自动 apply。API 与页面见上方 2026-12-27 19:05 章节。
- **关联查询（发现页）**：未识别域名 / IP、设备最近访问（30 天会话）中的每一项都可点“关联 IP / 反查域名”。域名查询合并路由器 DNS 查询日志历史与实时 A/AAAA 解析，IP 查询合并历史解析反查与实时 PTR；结果可继续点按钮递归关联；查询窗口支持 720 小时。
- **设备策略**：发现页每个设备可设为“跟随应用库”或“覆盖此设备全部流量”，弹窗提供全部国内 / 整机代理（国外）/ 跟随应用库三个常用预设，也可自定义 OpenBox 策略、节点组、具体节点、自动优选；并在同一弹窗维护“设备 + 应用”的应用级例外，第二、三层例外均为可选，支持保存并应用。
- **节点 / 订阅**：查看策略当前选择、自动优选组、订阅、165 个可用节点、延迟/评分。
- **诊断**：OpenBox/OpenClash/Passwall 状态、应用状态、配置快照回滚、操作审计。
- **安全应用**：以当前 redirect/TUN 配置为基座叠加 → `sing-box check` → 等待守护脚本安全窗口 → 重启 OpenBox → 按模式做健康检查（redirect：7892+DNS+baidu；TUN：`openbox-tun`+DNS+baidu）→ 失败自动回滚；成功后更新 `config.json.GOOD`。健康检查只读取 `/proc/net/tcp` 的监听状态，不会主动连接 redirect 入站；生成的 redirect 配置还会在 `ip_is_private → 直连` 前加一条本地回环拒绝规则，防止 `127.0.0.1:7892` 自连成环。
- **节点按需加载**：默认只把当前规则引用到的节点写入内核，避免一次加载全部订阅节点。注意：若选择“自动优选（全部节点）”，该规则会引用全部 165 个节点，等价于加载全部，建议优先用“按订阅自动优选”。自动优选组使用 `SP-自动-<订阅名>` / `SP-自动-全部` 命名。
- **服务**：procd 服务 `/etc/init.d/smart-proxy`，已 enable，开机自启。当前版本支持 sing-box 的 redirect/TUN 单内核，安全第一。
- **外网访问**：通过 Cloudflare Tunnel 暴露 `fenliu.example.com`；HTTPS 会话 Cookie 带 `Secure`，LAN HTTP 不带。
- **LuCI 内嵌入口**：LuCI 后台“服务 → 智能分流控制面板”直接内嵌面板，借 LuCI 登录会话通过 SSO 自动进入，无需再输入面板密码（类似 DSH 面板）。
- **国内直连（真正绕过代理引擎）**：OpenBox 重定向链之前用 `ipset openbox_cn` 做 CN IPv4 直连旁路；目标选择器中通过 OpenBox 策略 `国内` 选择（类型为“OpenBox 策略”，不再显示“国内直连（绕过 OpenBox 代理）”旧标签）。
- **引擎页**：显示 OpenBox / OpenClash / Passwall / ShadowSocksR Plus+ 的安装、启用、运行、配置/节点数和能力矩阵；OpenBox 数据面适配器已接入，另外三个引擎的规则导入适配器已接入（数据面切换待接入）。
- **四引擎规则导入（2026-12-26）**：每个引擎卡片都有“导入当前规则到 …”按钮。OpenBox 走安全 apply（有变更会重启内核）；OpenClash 生成 `splm_rules.yaml` + Ruby 覆写钩子（下次启动自动注入并创建 SPLM 策略组）；Passwall 创建/更新 `splm` 分流节点和 `splm_*` shunt_rules；ShadowSocksR Plus+ 写入 black/white/deny 列表托管区块。四个导入都不会启用或启动非 OpenBox 引擎，只是准备规则；每个引擎保留时间戳备份，卡片显示上次导入的统计、提醒和限制。
- **GeoSite 目录**：已识别本机 Loyalsoldier `GeoSite.dat` 地址库（1436 个 tag、506542 个域名），生成 `geosite-catalog.json`；自动匹配仍待接入。

## 当前状态（历史记录；最新状态见 2026-12-28 01:34 章节）

- 已应用：565 个启用应用，10 个目标组，30 条路由规则，17 条 DNS 规则，25 个节点，无额外按需节点。
- 设备策略：2 个整机覆盖（4 条源 IP 规则）、0 个应用例外。
- 当前运行配置为 redirect（7892/7891/7853）；`config.json` 与 `config.json.GOOD` 一致。面板 state 为 **pending=false、drift=false**（2026-12-26 00:33 通过本面板安全 apply 完成，已包含腾讯会议 / 腾讯视频规则、回环自连保护和健康检查修复）。
- 2026-12-26 00:24 应用失败根因：`lib/overlay.mjs` 的健康检查用 TCP 直连 7892 验证端口；sing-box 的 redirect 入站会把这条 `127.0.0.1:7892 → 127.0.0.1:7892` 的连接按 `ip_is_private → 直连` 再拨一次自己，递归耗尽文件描述符（日志 `connection to 127.0.0.1:7892`、`accept4: too many open files`），系统负载飙升到 47，随后 `curl www.baidu.com` 超时（HTTP 000）并被判定健康检查失败、自动回滚。现已在健康检查改用 `/proc/net/tcp` 监听检查，并在叠加配置中于 `ip_is_private` 之前加入 `127.0.0.1/32`、`::1/128` 到 redirect 端口的 `reject` 规则；详见 `/root/dsh-ws1/智能分流应用失败-7892自环与健康检查修复-20261226.md`。
- 2026-12-26 01:09 代理引擎冲突审计与四引擎导入：修复 ShadowSocksR Plus+ 即使禁用仍被 `boot-orchestrator/defer.list` 自动启动、并在无主节点时重启 dnsmasq 的问题；修复 OpenClash `socks_port=7891 / proxy_port=7892` 与 OpenBox 的 7891/7892 监听端口重叠的问题（改为 7894 / 7896）；新增 `openbox-engine-running.sh` 与 OpenClash/Passwall/SSR init、hotplug、校验/测试脚本的互斥启动守卫；把过宽的进程名匹配改为真实核心路径匹配。引擎页新增冲突审计卡片。规则已导入：OpenClash 963 条规则/9 个 SPLM 组（OpenClash 未配置，启动后自动注入）；Passwall `splm` 分流节点 16 段/834 个域名条件/127 个 IP 条件（无真实节点，需先添加节点并选择）；SSR Plus+ 代理 524、直连 567 个域名条件（仅代理/直连/拒绝三类）。详见 `/root/dsh-ws1/代理引擎冲突审计与四引擎规则导入-20261226.md`。
- 未应用提示的历史根因：2026-12-24 20:39 新增规则后，Open-Box 经自动更新/自动重启生成的 TUN 配置覆盖了 redirect 基座；本面板从 TUN 基座切换到 redirect 时健康检查失败并回滚，规则未应用，徽标因此一直显示。现已关闭 Open-Box 自动重启（原每日 04:00）与自动更新（原每 14 天 02:00），并完成一次从 redirect 基座的安全 apply。Open-Box 面板自身的 `pendingRestart`（`dns_node_resolver`/`nodes_and_groups`）是面板数据库与上次 TUN 部署的差异，只能在面板重新 deploy 才会清。
- 2026-12-24 22:21 根因修复：Open-Box 在 13:51 重新部署为 TUN（只有 7853/7891，没有 7892）后，旧的 `OPENBOX_REDIR` 跳转仍把 LAN TCP 转到 7892，导致 `connection refused/RST`。新增 `/usr/sbin/redirect-firewall-guard.sh` + `/etc/init.d/redirect-firewall-guard`，以 7892 的真实监听状态为准同步防火墙；同时修正 `ob-boot-start.sh`、`boot-orchestrator.sh`、`boot-watchdog.sh`，让内核以 7853/7891 判定就绪，redirect 与 TUN 两种模式都能正常开机；`smart-proxy` 现在同时支持 redirect/TUN 基座（保留当前模式与面板变更）、健康检查按模式判断，且 apply 会同时校验 PREROUTING 跳转和 CN 旁路。守护已加入 `/etc/boot-orchestrator/core.list` 并启用。
- 库数据：`/mnt/data/smart-proxy/data.db`。
- 配置/GOOD 原始备份：`/mnt/data/smart-proxy/backups/`。
- 可回滚快照：#2、#4（均为 24 节点基础配置）；重节点快照已清理，避免误回滚到高负载配置。
- 当前数据面：OpenBox。OpenClash 未启用（`enable=0`），当前 `NiceCloud.yaml` 已含 3 个原有分组 + 22 个 OpenBox 分组；PassWall 未启用（`enabled=0`、`tcp_node=nil`），已有 23 个 vless 节点与 22 个 OpenBox 分组节点；ShadowSocksR Plus+ 未启用（`global_server=nil`），已有导入节点、原 Clash 节点和新增的 `obgroups` 分组策略节点（24 节点、22 分组、821 条规则）。三者的全局主节点与启用开关均保持关闭，并由启动守卫阻止与 OpenBox 并行运行。
- 国内直连：`openbox_cn` 已加载 4134 个 CN IPv4 CIDR；PREROUTING 第 1 条为隐私 DNS、第 2 条为 CN 直连 RETURN，OpenBox 跳转在更后面，CN 流量不再进入 OpenBox。
- GeoSite/GeoIP：本机存在 OpenClash 的 Loyalsoldier `GeoSite.dat`（1436 tag / 506542 域名）、`Country.mmdb`；OpenBox 缓存有 14 个 geosite、11 个 geoip SRS。

## 外网访问（Cloudflare Tunnel）

- 入口：`https://fenliu.example.com/` -> `http://127.0.0.1:3037`。隧道为远程托管的 `router-tunnel`，修改 ingress 不需要重启 cloudflared。
- 新增/刷新 hostname 的脚本：`/mnt/data/smart-proxy/scripts/cf-expose-panel.cjs`。它读取 `/mnt/data/v6-access/cloudflare.env`，先备份当前 ingress，再保留全部已有规则、插入目标规则，并更新 `/etc/nexa-signal/cloudflared-ingress-backup.json`。
- DNS 已由通配 CNAME `*.example.com -> 00000000-0000-0000-0000-000000000000.cfargotunnel.com`（proxied）覆盖，无需给 fenliu 建单独记录。
- 本地登记：`cf-hosts-edit.sh save fenliu.example.com 3037 "智能分流控制面板"`；`hostnames.txt` 与 `tunnels.d/router-tunnel.hosts` 已同步。
- 验证：`fenliu` 公网 200；`openbox/dsh-tp/privacy/systemguard/desk` 现有入口保持可达；HTTPS 登录 Cookie 带 `Secure`，LAN HTTP 登录不带。
- 安全建议：这是公开的管理面板入口，建议在 Cloudflare Zero Trust 再加一层 Access（邮箱/OTP），并考虑使用与 OpenBox 面板不同的密码。当前面板登录密码仍为 Open-Box 面板密码。

## LuCI 后台内嵌入口（SSO）

- 菜单：LuCI 后台 **服务 → 智能分流控制面板**（`admin/services/smartproxy`，标题“智能分流控制面板”，order 66）；类似 DSH 的“DeepSeek Harness”入口。
- 文件：控制器 `/usr/lib/lua/luci/controller/smartproxy.lua`；视图 `/usr/lib/lua/luci/view/smartproxy.htm`。仅在 `/mnt/data/smart-proxy/server.mjs` 存在时显示菜单。
- 自动登录：面板服务启动时生成随机令牌并写入 `/var/run/splm-sso.token`（root 0600，48 位 hex，服务重启即轮换）。视图读取令牌并内嵌 `/api/sso?token=...`；`/api/sso` 校验后设置 `splm_session` Cookie，并 302 到 `/#splm_sso=<session>`。前端把会话令牌存入 `sessionStorage`，后续 API 使用 `Authorization: Bearer`；这样即使浏览器禁止 LuCI iframe 的第三方 Cookie，面板也不会再回到登录页。错误令牌返回 401。
- iframe 地址：LuCI 从 `luci.example.com` / `istore.example.com` 或 HTTPS/`X-Forwarded-Proto: https` 访问时，指向 `https://fenliu.example.com/api/sso?token=...`；LAN HTTP 访问时指向 `http://<当前主机>:3037/api/sso?token=...`，避免公网 LuCI 下内嵌内网地址不可达/混合内容问题。
- 安全边界：LuCI 菜单/页面本身仍由 LuCI 登录认证保护；面板直连（`fenliu`）仍使用面板密码。SSO 令牌是 LuCI 页面中的 bearer 凭证，不要发给不可信的人；重启 `smart-proxy` 可轮换。未添加类似 DSH `/cgi-bin/dsh` 的无认证静态跳转，避免未登录请求直接拿到令牌。
- 验证：控制器 entry 为 `admin.services.smartproxy` / 标题“智能分流控制面板” / order 66；令牌文件 0600、48 字符；错误令牌 401；有效令牌 302 + Set-Cookie；用 SSO Cookie 访问 `/api/state` 返回 200；`fenliu` 公网仍 200；LuCI index cache 已清理。
- 登录失败修复：`/api/login` 现在也会返回 `token`；登录页提示“这是 Open-Box 面板密码，不是路由器/LuCI 登录密码”。实测无 Cookie 仅 Bearer 访问 `/api/state` 200；SSO 的 session token 仅 Bearer 访问 200。
- 注意：添加控制器后已清除 `/tmp/luci-indexcache.*.json`，LuCI 下次加载会重建菜单。

## 国内直连（真正绕过代理引擎）

- 数据：`/opt/open-box/data/cn-cidrs.txt`，由 `/opt/open-box/data/geo-cache/geoip-cn.srs` 反编译得到，4134 个 CN IPv4 CIDR。
- 防火墙：`ipset openbox_cn`（hash:net, inet）加载 4134 条；nat PREROUTING 顺序为：1 `PRIVACY_DNS` → 2 `RETURN match-set openbox_cn dst` → 3 UDP/123 → 4 DOCKER → 5+ fw3 链 → 12 `OPENBOX_REDIR`。CN IPv4 流量在进入 OpenBox 之前直接 RETURN，不再经过 OpenBox（也不经过后续插入在它之后的代理引擎跳转）。
- 隐私优先：CN 旁路放在 `PRIVACY_DNS` 之后，隐私面板的 DNS 重定向仍先执行。
- 持久化：`/etc/openbox-redirect-setup.sh` 已加入 ipset 加载和 PREROUTING 第 2 位规则；开机、OpenBox 守卫自愈重启内核、OpenBox 重定向重建时都会重放。原脚本备份在 `/root/boot-logs/openbox-redirect-setup.sh.orig-*`。
- 面板：目标选择器把 OpenBox 的“国内”策略显示为“国内直连（绕过 OpenBox 代理）”；原来的“直连”改标为“直连（引擎内直连）”，二者语义不同。应用/设备/应用例外三个目标选择器共用此选项。
- 限制：当前 IPv6 由 OpenBox 阻止；本次只做 IPv4 CN 旁路。OpenClash/Passwall/ShadowSocksR Plus+ 仍未配置/未启用，不能与 OpenBox 并行运行；引擎页的“导入当前规则”已可把规则预写入三者（只写原生规则，不启用、不切换），实际数据面仍只有 OpenBox。

## 多引擎框架（规则导入已接入，数据面切换待接入）

- 引擎页：`引擎` tab 展示 OpenBox / OpenClash / Passwall / ShadowSocksR Plus+ 的安装、启用、运行、配置/节点数、能力矩阵。
- 当前状态：OpenBox 数据面适配器已接入且为数据面；OpenClash/Passwall/ShadowSocksR Plus+ 的规则导入适配器已接入（只写规则，不启用、不启动、不切换），三者仍未配置/未启用。
- 安全闸门：当前不是 OpenBox 数据面时，OpenBox 的 apply/rollback 在 UI 和 `/api/apply`、`/api/rollback` 均被拒绝，避免双引擎冲突。
- 待实现：数据面切换编排、切换前的 OpenBox 守卫/隐私面板协调、健康检查与失败回滚、按引擎的目标模型。当前应用库目标仍以 OpenBox 策略建模；规则导入已按各引擎原生能力实现，限制（SSR 无多策略分组、Passwall 设备策略/端口规则、OpenClash 兜底规则等）会显示在导入结果里。

## GeoSite / GeoIP 地址库（识别阶段）

- 本机完整 GeoSite 来源：`/etc/openclash/GeoSite.dat`（Loyalsoldier/v2ray-rules-dat，OpenClash `openclash_geo.sh` 可更新），10.1MB，1436 个 tag、506542 个域名。
- 生成的目录：`/mnt/data/smart-proxy/geosite-catalog.json`；解析脚本：`/mnt/data/smart-proxy/scripts/geosite-catalog.cjs`。
- 2026-12-26 18:14 清理后，应用库当前使用的 geosite tag：`category-ai-!cn`、`category-entertainment`、`geolocation-!cn`；后两者已补充到 OpenBox Geo 缓存。
- GeoIP：`/etc/openclash/Country.mmdb`（220KB）与 OpenBox 缓存 11 个 geoip SRS；`/etc/openclash/GeoIP.dat` 当前不存在。
- 待实现：构建域名索引（建议 SQLite/流式，避免一次把 50 万域名读入内存），在发现页自动匹配 geosite/geoip tag 并关联应用库；保留现有手动分组、手动入库；自动匹配结果需可手动确认/覆盖。

## 守护与安全

- OpenBox 的 `ob-config-guard` / `ob-health` / `ob-config-watch` / `ob-boot-guard` 守护脚本已于 2026-12-24 取消；Open-Box 面板的每日自动重启和自动更新已于 2026-12-24 21:09 关闭（`autoRestart.enabled=false`、`updates.openbox.auto=false`），避免自动切到 TUN 并覆盖本面板规则。本面板每次成功 apply 仍会同步更新 `config.json.GOOD`。
- **redirect 防火墙与内核模式守护**：`/etc/init.d/redirect-firewall-guard` 不被 `/opt/open-box` 升级覆盖。7892 监听时确保 `OPENBOX_REDIR` 跳转存在；7892 消失（TUN/内核停止/升级重启）时移除跳转和 CN 旁路，杜绝空端口 RST。服务已加入 `core.list`，boot-orchestrator 与 boot-watchdog 均会兜底启动。
- 本面板不切换内核：`openbox.switchKernel`、内核 switch 端点、面板 deploy 均被禁用/忽略。
- 多引擎互斥：OpenBox 为唯一数据面。`/usr/sbin/openbox-engine-running.sh` 会被 OpenClash/Passwall/ShadowSocksR Plus+ 的 init、hotplug、校验/测试脚本调用；OpenBox 运行时这些引擎拒绝启动或做核心校验。引擎页审计会检查这些守卫、rc.d/defer 自启项、配置开关、端口重叠和 dnsmasq 上游。Open-Box 面板自身的冲突联动会停掉同时运行的其它代理，因此不要在 OpenBox 运行时手动启动/校验其它代理核心。
- 本面板的叠加支持 sing-box redirect/TUN；OpenBox 面板可以正常应用/重启/升级。redirect 模式的 7892 跳转和 CN 旁路由独立守护按真实监听状态同步，TUN 模式下自动撤掉，网络不会因 7892 无监听而中断。若在 Open-Box 面板把内核切到 mihomo，智能分流叠加不会生效（本面板只支持 sing-box），但防火墙守护仍按 7892 监听状态同步，网络/开机链路不会因 7892 空监听而中断。OpenClash / Passwall / ShadowSocksR Plus+ 目前仍是未启用/未配置状态（规则已预导入），不能作为并行引擎；引擎页的导入按钮只写规则，**OpenBox ↔ OpenClash ↔ Passwall 的引擎级切换尚未实现**。
- 设备策略从“添加设备 + 局域网 IPv4”开始：**第一层全机基础策略（1 个）> 第二层应用库组例外（多选，可选）> 第三层应用库例外（多选，可选）**；第二、三层都可以留空，设备 IP 变化后需要重新保存策略，建议在路由器上做静态 DHCP 绑定。
- 识别基于库规则 + 现有策略规则（域名规则与 `ipCidr` 规则都参与，IPv4/IPv6 CIDR 均可）；DoH/ECH/QUIC 等无法从域名统计中识别的目标，需要在发现页手动加入库。

## 设备策略

- 发现页顶部“设备分流中心”提供「添加设备」（局域网 IPv4，自动识别 MAC），会把设备及其基础策略持久化；设备表仍有「设置设备策略」入口。每台设备卡片会实时列出当前已设置的三级规则：① 基础目标、② 应用库组例外（`分类名 → 目标`）、③ 应用例外（`应用名 → 目标`），未设置的层显示“未设置（可选）”，`沿用原策略` 悬停可看解析后的当前目标。弹窗按基础 + 可选例外排列：第一层基础策略（预设：全部国内 / 整机代理（国外）/ 跟随应用库），第二层应用库组例外（多选，可选），第三层应用库例外（多选，可搜索，可选）；二、三层在同一个弹窗里维护，保存本层后立即生效。二、三层目标支持统一设置、逐项目标和“沿用原策略”（`inherit`），已有例外行可直接改目标。未勾选例外时目标设置和本层保存按钮隐藏。目标与例外目标均采用“目标类型 + 具体项目”两级选择（见 2026-12-28 00:53、01:18、01:26 章节）。
- 默认基础策略为“全部国内”（`policy:国内`）。二、三层例外按“设备 + 应用库组 / 设备 + 应用库”覆盖对应目标；当前的 3 个主层为：**覆盖层（全局强制 > 设备应用例外 > 设备应用库组例外）> 基础层（GitHub 专用兜底 > 设备基础策略）> 应用库层（显式应用 > 应用库组/聚合规则 > 自动归集）**。旧版 8 个并列层保留在概览的折叠子顺序中。应用必须是启用状态；应用停用或被删除后例外会被跳过/清理。选择父分组会包含子分组；同一应用同时被父组/子组例外覆盖时，更具体的子组优先；已被第三层覆盖的应用不会再进入组例外。“沿用原策略”动态跟随应用库/组内各应用当前目标（策略/节点组/节点/自动订阅）。具体例外目标仍不能与基础策略相同；`inherit` 按应用库当前目标解析。
- 每个设备二、三层合计最多 20 个例外（前后端校验）；二、三层均可不填（0 个例外）；例外目标不能与已保存的基础策略相同。
- 覆盖目标：OpenBox 策略、节点组、具体节点、自动优选（全部 / 按订阅）；旧的 direct / reject 仅旧配置兼容，已从新建入口移除。
- 整机策略和设备应用例外的源 IP 会同时使用该设备的 IPv4 与观测到的全局/ULA IPv6；链路本地 `fe80::` 不作为策略匹配源。当前 LAN 未开启 RA/DHCPv6，所以实际仍以 IPv4 为主。
- 叠加顺序：设备应用例外、设备应用库组例外、整机设备规则、应用规则依次以 `source_ip_cidr` 插在 OpenBox 直连/私网规则之后；私网/局域网直连仍优先。
- 代理类设备目标会额外拒绝该设备的 UDP/443（QUIC），并带一条源 IP 对齐的 DNS 规则；直连/拒绝类走 `dns-direct`。
- API：`POST /api/devices/register`、`GET/PUT/DELETE /api/device-policies...`、`GET/POST/DELETE /api/device-group-policies...`、`GET/PUT/DELETE /api/device-item-policies...`（写操作需要 `X-SPLM: 1`）；批量接口和逐项/继承目标（`targets` 映射、`target_mode=inherit`）见 2026-12-27 23:32 与 2026-12-28 00:12 章节。
- 当前限制：设备策略与设备应用例外都按源 IP 匹配；设备 IP 变化后需重新保存，建议静态 DHCP。DNS 是否带源 IP 取决于重定向/DNS 入口是否保留客户端源地址。

## 分类子分组（国内细分 + “本人常用”附加标记，2026-12-25）

- 分类支持一级子分组（`categories.parent_id`）：应用库选中顶级分类后，下方显示“全部 + 子分组”筛选条，并有“+ 子分组”按钮；应用编辑弹窗的分类下拉按顶级分类分组（`optgroup`）显示，子项可直接归入具体子分组。
- “国内服务”（`cn`）下有 **8 个语义子分组 + 1 个虚拟筛选分组“国内-本人常用”**。498 个条目的主分类全部属于 8 个语义子分组；父分类 `cn` 不直接挂条目；`cn-personal` 为 `virtual_kind=favorite` 的附加标记视图，不接收主分类条目。

| 子分组 | id | 条目数 |
|---|---|---:|
| 国内-购物 | `cn-shopping` | 24 |
| 国内-社交 | `cn-social` | 15 |
| 国内-新闻/门户 | `cn-news` | 255 |
| 国内-影视 | `cn-video` | 35 |
| 国内-政务 | `cn-gov` | 61 |
| 国内-游戏 | `cn-games` | 30 |
| 国内-网络存储 | `cn-storage` | 8 |
| 国内-公司官网 | `cn-company` | 70 |
| 国内-本人常用（附加标记） | `cn-personal` | 20（与以上分组重叠，不重复计入 498） |

- 归类规则：按名称/域名关键词优先判断游戏、影视、网络存储、政务、购物、社交、公司/机构官网，其余归入“新闻/门户”。公司/机构官网包含银行、保险、电信、航空、快递、科技/汽车/家电企业、高校与科研机构等组织的官方站点；高校按 `.edu` / `.ac` 域名识别。财务、教育、健康、招聘、房产、汽车、旅游、工具、软件下载等通用信息/服务门户归入新闻/门户。
- 现有清单中独立的网盘/云盘条目有限，所以“网络存储”当前为 8 个（阿里云、263 邮箱、豆丁文库、道客巴巴、人人文库、e书联盟、夸克、daocloud.vip）；百度、腾讯微云等以父条目/子域名形式存在，未额外拆成独立条目。
- **“本人常用”已改为附加标记**（`items.favorite=1`），不再是互斥分类：条目保留语义子分组，同时可在应用库选中“国内-本人常用”作为额外筛选。条目卡片有“设为/取消本人常用”按钮和 ⭐ 徽标；编辑应用弹窗有“本人常用”复选框。应用内分类下拉不显示虚拟分组，服务端也禁止把虚拟分组设为主分类。
- 初始 20 个标记按 2026-11-25～2026-12-25 的 OpenBox 流量自动选出（连接数 ≥100 或总流量 ≥100MB），与之前名单相同；之后可在应用卡片或编辑弹窗手动增减。这 20 个条目的语义分组为：影视（bilibili、douyin、懂片帝、迅雷看看）、社交（腾讯）、购物（支付宝/淘宝）、新闻/门户（百度、网易、搜狗、必应、出境易）、公司官网（微软官网、华为、中国移动、WPS、UC、MIUI）、网络存储（夸克、daocloud.vip）。
- 本次调整只改 `items.category_id`、`items.favorite`、`items.updated_at`、`categories.virtual_kind` 和 `categories.description`，不改规则、目标、启用状态和条目 ID；没有执行 OpenBox apply（分类和 favorite 不参与路由叠加）。第一次归类备份在 `/mnt/data/smart-proxy/backups/cn-subgroups-20261225-215811/`，改为附加标记前备份在 `/mnt/data/smart-proxy/backups/pre-favorite-marker-20261225-220850/`（含 `data.db.pre`、`items-before.json`、`categories-before.json`、迁移脚本与映射）。

## 分组管理：组默认目标 / 重命名 / 删除 / 批量迁移（2026-12-26；组默认目标 2026-12-28）

- 应用库选中顶级分类或子分组后，筛选条下方显示“当前分组”行：🎯 **组默认目标**、✏️ **重命名**、🗑 **删除分组**，并显示组默认目标徽标、该分组的应用数（顶级分组含子分组）、直属应用数、子分组数，以及跟随组默认目标的应用数。虚拟筛选分组（`virtual_kind`，如“国内-本人常用”）不能设置组默认目标、重命名或删除；包含虚拟筛选子分组的分组（如 `cn`）暂不能删除。
- **组默认目标**：2026-12-28 新增；弹窗可设置分类的默认目标，应用条目可选择跟随组默认目标，详见 2026-12-28 00:22 章节。
- **删除分组**会打开确认弹窗，显示直属应用数 / 子分组数，并允许选择“分组内直属应用迁移到”的目标分组（默认：子分组→父分组，顶级分组→未分类）。删除后子分组自动升级为顶级分组（子分组及其应用不删除），直属应用按所选目标迁移或设为未分类。API：`DELETE /api/categories/<id>`，可选 JSON body `{move_to: "<category id>"}`，返回 `{deleted, moved, promoted}`；虚拟分组、含虚拟子分组的分组，目标为自身 / 虚拟分组 / 不存在时服务端拒绝。若该分组（含子分组）仍有 `target_mode=category` 的应用，删除会返回 400，需先改为具体目标或迁移。
- **批量迁移**：应用库工具栏新增“批量迁移”按钮，打开弹窗按当前筛选的来源分组（顶级分组包含全部子分组；虚拟“本人常用”不可迁移）列出应用，支持弹窗内搜索、逐项勾选、全选当前列表、选择目标分组（含未分类）后提交。主界面搜索词会带入弹窗，可清空搜索查看全部。API：`POST /api/items/bulk-category`，body `{ids: [...], category_id: "<id 或空字符串>"}`；只更新 `items.category_id` / `updated_at`，不删除应用，不改变规则、目标或启用状态；返回 `{moved, requested, category_id}`。若迁移的 `category` 模式应用在新分组没有可继承的组默认目标，返回 400。
- **重命名**：`PATCH /api/categories/<id>`（接受 name / icon / color / description / sort / parent_id，以及组默认目标 `target_mode` / `target_value` / `target_subscription` 和 `apply_to_items`；空名称、虚拟分组、把分组挂到虚拟分组下均拒绝）。名称变更不改变分组 ID，应用归属不变。
- 分类名称 / 图标 / 排序 / 归属变更不参与路由叠加，不需要为了这些变更本身点击“应用更改”；**组默认目标变更或把应用改为跟随组默认**会改变路由目标，需要应用。删除分组只删除 categories 行，不删除应用条目。

## GitHub 国内直连加速（2026-12-26；2026-12-28 仅保留 GitHub 专用兜底，09:55 起改走 Github 代理组 + dns-proxy）

- **入口**：顶部页签 **“GitHub 兜底”**（`data-tab="fallback"`），接口 `GET /api/fallback`（仅返回 `github` 对象）。2026-12-28 起该页只保留 GitHub 专用兜底路由、方案测速/切换、当前映射和下载镜像参考；通用“总兜底”已删除。2026-12-28 09:55 后 GitHub 路由经 Github 代理组，DNS 由 dns-proxy 远程解析；方案映射用于精确 S3/Fastly 域名列表与镜像参考。
- **总兜底（已删除）**：`fallback_direct` 配置项、`POST /api/fallback/general`、UI 卡片/开关以及 `overlay.mjs` 的无条件直连插入逻辑均已移除；未命中应用库/设备策略的流量按 OpenBox 原有策略处理。页面修改仍需点“应用路由更改”或顶部“应用更改”（重启 OpenBox 内核约 5–10 秒）。
- **GitHub 五方案**：
  1. GitHub520（HelloGitHub，`https://raw.hellogithub.com/hosts`，国内直连获取）；
  2. GitHub-IP-hosts（ittuann，经本机 OpenBox 代理 7891 获取）；
  3. GitHub-IP-hosts（adoyle-h，经本机 OpenBox 代理 7891 获取）；
  4. 合并优选（三个源 + 官方 DNS 合并，每个域名取测速最快的 IP）；
  5. 官方 DNS（通过 223.5.5.5 解析 GitHub 官方 IP，不使用 hosts 覆盖）。
- **测速与排序**：每次刷新抓取三个 hosts 源并合并官方 DNS，对 `github.com`、`codeload.github.com`、`raw.githubusercontent.com`、`objects.githubusercontent.com`、`github-releases.githubusercontent.com`、`github-production-release-asset-2e65be.s3.amazonaws.com` 做 TCP 443 测速；分数为关键域名最快 IP 的平均延迟。`github_accel_mode=auto` 自动选最快可用方案，`manual` 固定用户选择；五个方案按 `valid` 和延迟排序，页面只显示前五名。当前测速结果为 merged 114ms、official 119ms、github520 125ms、adoyle 127ms、ittuann 139ms，自动选中 merged。
- **透明生效方式**：`overlay.mjs` 在 `route.rules` 的 OpenBox 基础直连规则之后插入 GitHub 路由（`domain_suffix` 固定 GitHub 域名集合 + 映射中不在后缀集合里的精确域名），出站为 `直连`；2026-12-27 23:57 权级统一后位于设备第二/三层例外之后、设备基础策略之前，对应 DNS 也插入同一位置；`dns.rules` 为精确域名到 `ob-gh-accel`（sing-box `type: hosts`，`predefined` 为选中方案的 86 个域名/IP）以及 GitHub 后缀到 `dns-direct`。`stripOverlay()` 会移除 `ob-gh-accel` hosts 服务；overlay state/fingerprint 包含 `githubHosts`，因此切换方案可被 pending/drift 检测。当前配置层级计数和索引以 2026-12-27 23:57 章节为准。
- **所有终端**：LAN 终端经路由器 dnsmasq 转发到 OpenBox 的 7853 DNS；A 查询命中 `ob-gh-accel`，GitHub 路由直连。硬编码 DoH/外部 DNS 的终端需由隐私面板 DNS 劫持或 TUN hijack 覆盖。应用路由后服务端会执行 `dnsmasq reload` 清缓存；客户端自身的 DNS 缓存需自行刷新。
- **下载镜像参考**：页面同时测速并列出 gh-proxy.com、ghproxy.net、gh.monlor.com、edgeone.gh-proxy.org、ghproxy.monkeyray.net 作为手动下载前缀参考。它们是路径前缀型镜像，需要客户端改写 URL；不能透明改写 HTTPS 的 github.com 访问，因此不参与“所有终端透明直连”的方案选择。
- **当前状态**：`github_enabled=true`、`mode=auto`、`selected=merged`；`github.com` 经 DNS 返回 57.155.223.240，路由器直连 HTTPS 200（约 1.2s）；Baidu/Google/OpenAI/Telegram 站点测速仍绿；smart-proxy `pending=false、drift=false`；OpenBox 面板 `pendingRestart` 仍只显示预期的 `nodes_and_groups`。
- **适用范围**：透明 DNS/IP 加速能提升 GitHub 页面/下载的直连可达性，但不是 ghproxy 那种 URL 重写；若需 `https://ghproxy.com/https://github.com/...` 形式，需客户端手动使用镜像前缀或另装浏览器/代理改写方案。

## 发现页统计 / 清空 / 关联查询

- **时间窗口**：最近一周（7×24 小时 / 168 小时）是一张“最近一周连接”卡片（汇总、控制按钮和连接明细在同一张卡片）；上方另有“当前活动连接”卡片，只显示活动连接，不再有“最近 2 小时连接”视图。汇总从 OpenBox `traffic_daily` 的小时桶读取，实时连接时间/时长来自本面板每 5 秒的 `connection_sessions` 采样，不调用 OpenBox 面板 deploy。
- **连接明细**：一周卡片显示“设备 → 访问目标”明细表（设备、IPv4/IPv6、域名/IP、连接数、最近连接、最后活动、时长、流量、识别、查询/加入库）；每台设备最多展示流量最高的 500 个目标。表头排序共用 `S.connSort`。一周窗口内连接数/流量覆盖 OpenBox 小时桶中的全部连接，未识别和会话采样同样使用 168 小时。
- **当前活动连接（5 秒采样）**：服务端每 5 秒调用 OpenBox `/api/controller/connections`；前端每 5 秒请求 `/api/discovery/live?active=1`。顶部“当前活动连接”卡片只展示活动连接；没有活动连接时只显示空状态，不再展示最近 10 条采样会话或已结束会话预览。已有会话的 `start_at` 精确到 OpenBox 的 connection start，`closed_at` 在下次采样发现连接消失时写入，因此已结束会话时长精度为 5 秒采样间隔。采样记录保存在 `data.db.connection_sessions`，最多保留 30 天（720 小时）；在设备卡片的“最近访问（30天）”中按设备分页查看。
- **排序与筛选**：每个功能区域内置筛选框（当前活动连接 `live`、最近一周 `week`、未识别 `unknown`、设备 `devices`），只隐藏本区域行；表头点击排序，活动连接用 `S.liveSort`、汇总用 `S.connSort`、未识别用 `S.unknownSort`、设备用 `S.deviceSort`。当前活动连接与最近一周连接工具栏另带“显示条数”选择（50 / 100 / 200 / 500 / 全部，默认全部）和总数；表格显示高度为 70vh。不再有独立的“筛选与排序”卡片。输入框聚焦时自动刷新暂停。最近访问弹窗使用独立搜索与分页。
- **实时更新**：当前活动连接和一周汇总均每 5 秒自动刷新（“实时：开/关”在当前活动连接卡片右上角，状态保存在 localStorage）；只在发现页签、页面可见、无弹窗/输入焦点且没有手动统计进行中时刷新，刷新会保留窗口和表格滚动位置。服务端采样由 smart-proxy 启动后独立每 5 秒运行，不依赖浏览器是否打开发现页。
- **重新统计**：`GET /api/discovery?hours=168&refresh=1` 只重新读取流量分桶，**不再强制重建** GeoSite/策略识别索引；需要重建时使用页面“重建识别库”或 `POST /api/index/refresh`（较慢）。发现页同时请求一周汇总和当前活动连接两份数据，用 `Promise.allSettled`，一份失败不影响另一份；请求带时间戳避免缓存，加载标记即使渲染异常也会复位。
- **IP 识别**：识别索引现在同时收录应用库与现有策略的 `ipCidr` 规则（`/32`、`/128` 和任意 CIDR 网段，IPv4/IPv6），发现页的未识别 IP 加入库后即按该应用/策略显示，不再留在“未识别域名 / IP”列表。索引缓存带版本号，代码升级后会自动丢弃旧缓存并重建；域名规则识别逻辑保持不变。
- **一键清空**：`POST /api/discovery/clear`（`{restore:false}`）只在面板 settings 中写入 `discovery_reset_at`。因为流量按小时分桶，清空从**下一整点**开始生效；清空时间点之前的桶被本面板忽略，OpenBox 自身的流量统计与历史数据完全不删除。`{restore:true}` 可恢复显示完整窗口。清空状态下卡片按钮会变成“恢复并重新统计”，顶栏“刷新”也会先恢复完整窗口；浏览器整页刷新仍保留清空视图，可直接点“恢复统计”。
- **设备字段**：设备卡片显示设备名称 / 型号、内网 IPv4、IPv6 与 MAC。名称优先取 `device_labels` 自定义名称，其次 OpenBox clients / DHCP lease 主机名；可在卡片上点“✏️ 改名”手动输入，留空保存恢复自动名称（`PUT /api/device-labels`）。`127.0.0.0/8` 与 `::1` 回环设备/流量会从发现页过滤。`192.168.225.1` 已预置标签 `X55上网卡`。IPv6 优先取 `ip -6 neigh` 在 LAN（br-lan/lan*）上观测到的地址；没有观测值时显示由 MAC 推导的 EUI-64 链路本地地址并标注“（推导）”。当前 LAN 未开启 RA/DHCPv6，因此通常只有链路本地 IPv6。
- **最近访问**：设备卡片显示近 7 天主要访问前 3 条；点击“最近访问（30天）”打开分页弹窗，按设备查看 30 天内全部 5 秒采样连接会话（含活动/已结束、可筛选域名/IP）。会话表 `connection_sessions` 保留 30 天；设备卡片一周流量目标上限仍为 500 个。API 见 2026-12-28 01:16 章节。
- **关联查询 API**：`GET /api/discovery/lookup?host=<域名或IP>&hours=168`（前端传 `hours=720`，服务端上限 720）。域名→IP 使用 `/tmp/privacy-panel-dns.log` 历史关联（按 dnsmasq 事务号关联 CNAME 链）+ 实时 A/AAAA；IP→域名使用历史关联 + 实时 PTR。`live=0` 可跳过实时查询。历史日志受 `/usr/lib/privacy-panel/log-maintainer.sh` 的 2MB 轮转限制。

## 新连接 / 未匹配流量默认国内直连（历史默认行为；通用总兜底已于 2026-12-28 删除）

- `lib/overlay.mjs` 在所有面板应用规则 / 设备策略之后、OpenBox 现有策略规则之前，追加 `invert:false` 的面板级兜底规则：**route → `国内`**（仅当该策略当前分类为 direct；若被改成代理则自动改用 `直连`）和 **DNS → `dns-direct`**。
- 因此，只要流量未被面板应用库 / 设备策略 / 基础直连私网规则命中，就会走国内直连，**不再跟随 OpenBox 现有分组/分流策略**；已被面板规则命中的流量仍按面板规则走。未入库的 Telegram 等域名也会被强制直连。
- 规则属于面板 overlay，会被 `stripOverlay()` 移除后重建；需在面板点 **应用更改** 后才会写入 OpenBox。发现页“未识别域名 / IP”卡片显示“未匹配默认：国内直连”，待应用时附加“（待应用）”。

## AI 智能查询（域名 / IP / IPv6）

- 顶部新增 **AI 查询** 页签。输入应用/网站名、域名、IPv4 或 IPv6，后端调用本机 DSH 的 `dsh --profile headless` agent（共用 DeepSeek 凭据、模型和 `web_search` / `web_fetch` 工具，但使用独立的 DSH home）联网检索，返回官方域名、子域名后缀、IPv4/IPv6、分类、来源和备注。
- 采用后台任务：`POST /api/ai/search` 立即返回 `jobId`，前端轮询 `GET /api/ai/search/<jobId>`，避免长请求被代理/CF 超时；同一时间只允许一个 AI 查询，超时为 240 秒。headless 子进程使用 `--jitless --no-memory-reducer --no-concurrent-marking --no-concurrent-sweeping`，以适配本机无 `madvise(2)` 的内核；其 V8 堆上限为 160 MB。可用内存低于 128 MB 时最多等待 30 秒，仍不足才拒绝查询。DSH Web 的堆上限为 448 MB（写入 `run-web.sh`，已在 2026-12-25 23:35 重启后生效），为 AI 查询留出更多余量。
- 进程隔离：AI 查询的 `lib/bin.js --profile headless` 子进程独立于 DSH Web。`run-web.sh` 的残留实例清理和 `dsh-auto-update.sh` 的停止逻辑都只匹配 `lib/bin.js web`，因此重启 / 升级 DSH Web 不会再误杀正在运行的 AI 查询（2026-12-25 修复）。AI 查询使用独立的 `DSH_HOME`（默认 `/tmp/splm-ai-work/dsh-home`，从真实 DSH home 复制 headless profile），不共享内置 DSH Web 的 sessions / projection cache / workspace registry / profile 写入；子进程 `nice 10`、CPU 亲和默认最后一个核（`SPLM_AI_CPU_MASK`）、`oom_score_adj=500`，并设置 `SPLM_AI_DSH_HOME` 可覆盖独立 home。这避免 AI 查询占用内置 DSH 面板的存储锁或抢占其 CPU / 内存。
- **优先数据来源**：查询 prompt 要求优先检索路由器 / 防火墙官方社区、论坛、知识库和规则库（OpenWrt / ImmortalWrt、爱快 iKuai、MikroTik RouterOS、pfSense / OPNsense、Fortinet、Cisco、华为 / H3C、Ubiquiti、TP-Link、华硕、AdGuardHome、Pi-hole、Clash / Mihomo / Surge 规则集、v2fly/domain-list-community、blackmatrix7/ios_rule_script 等），再检索软件官方社区 / 论坛、官方帮助、GitHub / GitLab issues / discussions 和官方文档，重点查找拦截 / 放通 / 白名单 / 黑名单规则。结果新增 `sources[].sourceType` 与 `ruleSources[]`（含实际看到的 `rules` 片段），UI 按优先级显示“优先规则来源”；未找到高优先级规则来源时返回 warning。
- 结果页可勾选精确域名 / 域名后缀 / IPv4 / IPv6 组；域名类查询默认只勾选域名规则，IP 组默认不勾选（多为共享 CDN，避免误伤其他站点）。可一键加入软件库、一键全局分流，或打开应用编辑弹窗检查后加入。
- **一键加入软件库**：创建/更新同名词条，写入所选规则、分类、目标和显式应用层的层内优先级 1；`force_global=0`，保留现有设备单独策略。
- **一键全局分流（所有设备）**：同上，但写入 `force_global=1`。overlay 会把这类条目的规则放在设备策略 / 设备应用例外之前，确保所有设备统一走该目标。
- 条目编辑弹窗新增“全局强制（最高主层；所有设备统一使用该目标，覆盖设备策略与 GitHub 专用兜底）”复选框；应用库卡片显示权级徽标。AI 同名条目会合并规则，已有大分类覆盖会提示；新建条目使用显式应用层的层内优先级 1，以便更具体地覆盖已有大分类。2026-12-27 23:57 起，排行榜/聚合规则属于更低的 `ranking` 权级，不再因数字更小覆盖显式应用。
- `items.force_global` 为新增列；AI 查询会在独立 DSH home 生成临时 headless session，查询消耗 DeepSeek 额度，不会出现在内置 DSH Web 的会话列表中。所有条目变更仍需点击顶部 **应用更改** 后才写入 OpenBox。

## 服务管理

```sh
/etc/init.d/smart-proxy status
/etc/init.d/smart-proxy start
/etc/init.d/smart-proxy stop
/etc/init.d/smart-proxy restart
```

- 启动脚本：`/etc/init.d/smart-proxy`（`START=99`，已 enable：`/etc/rc.d/S99smart-proxy`）。
- 进程需要 `--jitless`、`LD_PRELOAD=/mnt/apps/dsh/libmadvfix.so`，以及 `--no-memory-reducer --no-concurrent-marking --no-concurrent-sweeping`：此内核无 `madvise(2)`，V8 空闲/并发 GC 也会触发 `Check failed: 0 == ret`。脚本已处理，请勿随意改回 JIT 或删掉这些参数。
- 日志：syslog（`logread -e node` / `logread | tail`）；服务本身也输出启动日志。
- 端口：`3037`（绑定 `0.0.0.0`，防火墙按 LAN 规则放行；仅应在局域网访问）。
- API 需要登录会话；写操作需要 `X-SPLM: 1` 头。登录会话存在内存中，重启服务会退出登录。
- 通过 Cloudflare Tunnel 访问时，登录 Cookie 带 `Secure`；Cloudflare 侧建议再加 Access。

## 关键文件

| 文件 | 说明 |
|---|---|
| `/mnt/data/smart-proxy/server.mjs` | HTTP 服务、API、状态 |
| `/mnt/data/smart-proxy/lib/overlay.mjs` | 安全叠加、校验、重启、回滚、自动组、按需节点 |
| `/mnt/data/smart-proxy/lib/db.mjs` | 库 SQLite、89 个种子应用、种子版本 3 |
| `/mnt/data/smart-proxy/lib/openbox.mjs` | OpenBox 面板 DB/API 客户端（node:http） |
| `/mnt/data/smart-proxy/lib/discovery.mjs` | 设备/域名发现与分类 |
| `/mnt/data/smart-proxy/public/` | 单页面板（index.html / app.js / style.css） |
| `/opt/open-box/etc/config.json` | 当前运行配置（当前为 redirect，也支持 TUN） |
| `/opt/open-box/etc/config.json.GOOD` | 守护/面板恢复基线 |
| `/etc/init.d/smart-proxy` | procd 服务 |

## 后续可做

1. OpenClash / Passwall / ShadowSocksR Plus+ 的数据面切换编排（含 OpenBox 守卫/隐私面板协调、健康检查、回滚）；规则导入已接入，切换前需要用户先配置订阅/节点。
2. GeoSite/GeoIP 域名索引与发现/应用库自动匹配；当前只完成地址库识别，自动匹配 UI/入库确认待接入。
3. 按应用 + 按设备的细粒度规则在各引擎上的映射（OpenClash 原生支持；Passwall/SSR Plus 受原生能力限制）。
4. 设备应用例外的批量管理/模板、节点质量历史与自动组策略调优。
5. 分类/子分组级默认分流目标与批量目标设置（当前子分组仅用于归类和筛选，条目仍使用各自目标）。
