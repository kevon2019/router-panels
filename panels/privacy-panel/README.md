# OpenWrt 拦截控制面板

在 QWRT / OpenWrt 路由器本机运行的隐私 / 广告 / 高级拦截控制面板，界面参考并使用了
[不翻车：用 OpenWrt 屏蔽手机隐私上传](https://bufanche.com/guides/openwrt-block-phone-telemetry/)
的 A/B 分级清单。面板本身由 dnsmasq、iptables、BusyBox shell、uhttpd CGI 组成，
不额外安装软件包。

## 访问

- 地址：`http://192.168.1.254/privacy/`
- 公网入口：`https://privacy.example.com/`（由 Cloudflare Tunnel 转发；
  根路径自动跳转到 `/privacy/`，也可直接访问 `/privacy/`）。
- LuCI 入口：登录 LuCI 后，在“服务”菜单中打开“拦截控制面板”，面板以内嵌
  iframe 方式显示，并同时提供独立入口和公网入口链接。
- 首次部署时 `deploy.sh` 会输出随机初始密码。
- 密码以加盐 SHA-256 保存在 `/etc/privacy-panel/passwd`，不保存明文。
- 忘记密码：SSH 登录路由器后执行
  `/usr/lib/privacy-panel/reset-password.sh`。

### Cloudflare 公网入口

- DNS：`privacy.example.com` 的显式代理 CNAME 指向
  `00000000-0000-0000-0000-000000000000.cfargotunnel.com`。
- 隧道中 `privacy.example.com` 的 ingress（远程管理，版本 12）只放行三条路径到 `127.0.0.1:80`：
  `^/$`、`^/privacy(/.*)?$`、`^/cgi-bin/privacy$`，其余路径落到 404。
  因此该域名下无法打开 LuCI；`luci.example.com` 仍保持原样。
- `/www/index.html` 是多个主机的共用入口页，现在按 Host 选择跳转目标：
  `privacy.example.com` 跳 `/privacy/`，`systemguard.example.com` 跳
  `/guard/`，其他主机照旧跳 `/cgi-bin/luci/`。
- 修改前备份：
  `/etc/cloudflared/backup/ingress-before-privacy-20261221-135928.json`、
  `/etc/cloudflared/backup/index.html.before-privacy-20261221-135943`。

## 能做什么

- 开关 A 级 / B 级 / 常见 DoH 域名清单。
- 添加“自定义拦截”和“放行白名单”，立即重写 dnsmasq 配置。
- 更新清单：从 `bufanche.com/downloads/privacy-blocklist/` 下载
  `domains-A.txt`、`domains-AB.txt`、`ip-list.txt`、`NOTICE.txt`，校验后替换。
- DNS 强制劫持（默认关闭）：把 LAN 发往任意地址的 UDP/TCP 53 劫持到本机 dnsmasq。
- 阻止 DoT / DoQ：丢弃 LAN 发往 853 端口的 TCP/UDP。
- 运营商 IP 兜底：丢弃清单中的 4 个公网 IP。
- 全网自动拦截：广告自动拦截（默认智能推荐：Anti-AD + HaGeZi Light + OISD Small）和高级自定义自动拦截
  （默认 OISD Big，可自定义 HTTPS 源），后台自动联网更新；默认关闭。
- AI 季度规则补充：每 3 个月由 AI 为广告拦截、自定义拦截、自定义高级拦截补充规则；AI 半年数据库评估：每 6 个月调研路由器/防火墙官网与社区的最新 DNS 拦截库并自动应用。使用本机 DSH/DeepSeek 额度，内存不足自动延后，详见下方“AI 季度规则与半年数据库评估”。
- 防火墙/劫持规则可按 MAC 限定设备；域名清单对所有走本机 DNS 的终端生效，
  使用外部 DNS/DoH 的终端会绕过。
- 广告/高级页支持按设备自动视频判断：通过视频 CDN 查询特征临时把该设备切到
  视频谨慎 DNS 视图；这是启发式，不识别 App 页面区域。
- IPv6：域名规则本身同时覆盖 A/AAAA；IP 规则和 IP 清单支持公网 IPv6。
- 查询日志统计：显示今日命中、日志窗口内高频域名和最近命中；每条命中显示终端名称、IP、MAC。
- 一键清理查询/拦截日志，清理后命中统计归零。
- 域名检测：查看清单归属，并通过本机 dnsmasq 实际解析一次。
- 查看 DNS / 防火墙健康状态，一键重新应用。

## 默认状态

`ENABLE_PRIVACY=1`、`ENABLE_A=1`、`ENABLE_B=0`、`ENABLE_DOH=0`、`ENABLE_STATS=1`、
`ENABLE_ADS_AUTO=0`、`ENABLE_ADV_AUTO=0`、`ENABLE_AI_UPDATE=1`、`DNS_HIJACK=0`、`BLOCK_DOT=0`、
`BLOCK_IPS=1`、`AD_PROFILE=daily`、`AD_AUTO_VIDEO=0`、`AD_AUTO_VIDEO_TTL=900`。

本次运行配置为 `ENABLE_PRIVACY=1`、`ENABLE_ADS_AUTO=0`、`ENABLE_ADV_AUTO=1`、`ENABLE_AI_UPDATE=1`、
`AD_PROFILE=daily`、`AD_AUTO_VIDEO=0`、`AD_AUTO_VIDEO_TTL=900`；DNS 强制劫持
在页面中切换为 `1`（源码默认仍为 `0`）。广告/高级分组为配置版本 2 的手动
分组，默认启用“智能推荐·均衡”：广告为 Anti-AD + HaGeZi Light + OISD Small，
高级为 OISD Big；自动库已实际拉取，广告库 185,754 条域名、高级库 217,236 条
域名，合并应用后 dnsmasq 生效约 30 万条地址规则。可在“广告分组/高级分组”
里切换其他内置分组或自动 Top N。

DoT 拦截默认关闭，因为手机“私人 DNS”设为“指定主机名”时，阻断 853 会让
手机直接无法上网。确认手机设置后再打开。

DNS 强制劫持默认关闭。关闭时：

- 走路由器 DHCP 下发的 DNS（本机 dnsmasq）的终端，A 级/广告/高级域名清单
  仍然生效；dnsmasq 只把未拦截域名转发到 Openbox DNS（`127.0.0.1#7853`）。
- 手动设置外部 DNS、DoH 或 DoT 的终端会绕过域名清单，但不会被强制改道，
  因此 Openbox 节点不稳定不会扩大影响这些终端。
- `PRIVACY_DNS` 只挂在 `br-lan` 入站 53 端口，`PRIVACY_RAW` 也只处理 LAN
  入站；Openbox 自身的 DNS/代理出站不经过这些链。

需要覆盖使用外部 DNS 的终端时，先在“防火墙生效范围”选中目标 MAC，再短暂
开启 DNS 强制劫持；未选设备时开启会对全部 LAN 设备强制改道。确认 Openbox
节点稳定后再开启。代价是：把 DNS 写死到 8.8.8.8 等外部服务器的设备，在
默认配置下会绕过域名清单；这是为保证不断网和不动 Openbox 而做的取舍。

以下联网检测/门户探测域名永远不会进入拦截清单（即使上游清单或自定义规则命中）：
`connectivitycheck.gstatic.com`、`connectivitycheck.platform.hicloud.com`、
`connectivitycheck.cbg-app.huawei.com`、`connectivitycheck.platform.dbankcloud.cn`、
`connect.rom.miui.com`、`captive.apple.com`、`www.msftconnecttest.com`、
`www.msftncsi.com`、`detectportal.firefox.com`、`www.gstatic.com` 等。

## 全网自动拦截

- 广告自动拦截：默认智能推荐“Anti-AD（中文广告/追踪）+ HaGeZi Light +
  OISD Small（国际广告/追踪）”，默认关闭。
- 高级自定义自动拦截：默认使用 OISD Big；可切换到 GitHub 高星库或自定义 HTTPS
  列表。默认关闭。
- 自动库的域名拦截覆盖范围与 A 级相同：只对使用本机 DNS 的终端生效；
  使用外部 DNS/DoH 的终端会绕过。
- 后台 `update-auto-lists.sh` 每 5 分钟检查一次，分类超过 24 小时自动联网更新；
  “立即更新自动库”可手动触发。每个源最大 8 MB、最多 50 万条有效域名；
  分类合并后最多 100 万条域名、10 万条 IPv4。
- 支持纯域名、hosts、`address=/domain/` 和简单 Adblock 域名规则
  （`||domain^`、`@@` 例外会忽略）；所有域名重新校验后再写入 dnsmasq。
  合并后会按父域名去重：例如已拦截 `example.com` 时不再保留
  `ads.example.com`，因为 dnsmasq 的 `address=/example.com/` 已覆盖所有子域，
  可明显减小多库合并后的体积和 dnsmasq 内存占用。
- 可用内存低于 300 MB 时会跳过更新并记录到 `/tmp/privacy-panel-auto.log`，
  避免在内存紧张时直接重启 dnsmasq；释放内存后会自动恢复。门槛保存在
  `/etc/privacy-panel/config` 的 `AUTO_UPDATE_MEM_MIN`，可在“内存 / 开机时序 /
  守护狗”面板中调整。
- 源目录和分组：
  - `/usr/share/privacy-panel/auto-catalog-candidates.json`：GitHub 候选库和文件映射。
  - `/etc/privacy-panel/auto-catalog.json`：运行时榜单（星标、推送时间、Top 10）。
  - `/etc/privacy-panel/auto-groups.json`：广告/高级两组的分组、当前模式和自动 Top N。
  - 广告/高级都支持“手动分组”和“自动组合”。自动模式按 GitHub 星标从候选库
    中取前 N 个主文件合并，可按需同时加载 IP 变体；候选库超过一年没有 push
    会自动失去资格。已归档仓库不会进入自动组合；某个源下载或校验失败时，
    自动组合会按星标顺序顺延到下一个候选，直到凑够 N 个可用源。
  - 手动分组可勾选固定的 Anti-AD/OISD、GitHub 库的任意变体、IP 变体和自定义
    HTTPS 来源；支持创建、编辑说明、删除和切换。分组至少需要 1 个来源，说明
    最多 300 字。内置广告分组为：
    - 智能推荐·均衡：Anti-AD + HaGeZi Light + OISD Small（默认）
    - 轻量省内存：仅 Anti-AD
    - 视频广告强化：智能推荐 + YouTube Ads
    - 全面增强：HaGeZi Multi + Anti-AD + 217heidai DNS + AWAvenue
    - GitHub 高星全量：Top 10 候选库合并（体积最大）
  - 内置高级分组为：推荐（OISD Big，默认）、隐私/追踪强化、恶意/钓鱼强化、
    GitHub 高星全量。
  - GitHub 榜单脚本 `refresh-auto-catalog.sh` 会自动查星标和最近 push（受 GitHub
    API 限额保护）；列表文件下载优先走 `gh-proxy.com` 镜像，失败再回退原始地址。
  - 固定源仍在：广告智能推荐包含 Anti-AD 和 OISD Small，高级默认 OISD Big。
  - IP 变体（HageZi TIF、BlockListProject abuse.ip、Dandelion 广告 IP 等）由
    `ipset` 管理，仅支持公网 IPv4，并在 LAN 入站 LAN 设备范围内丢弃；不会接管
    Openbox 自身出站。

## AI 季度规则与半年数据库评估

- 开关：`ENABLE_AI_UPDATE=1`（默认开启，可在“广告拦截/自定义高级拦截”页的“AI 智能规则更新”卡片关闭）。关闭后不再自动调用 AI，三个 AI 补丁列表也停止生效；已经切换的“AI 半年评估”分组仍保留，可在广告/高级分组里手动切回。
- 每 3 个月（季度）：后台调用 DSH AI 检索最近 3 个月的广告、追踪、隐私遥测、恶意/钓鱼域名；写入 `ads` / `custom` / `adv` 三个 AI 维护列表，自动重载 dnsmasq。只接受含 HTTPS 来源的域名；放行白名单、保护域名、视频安全域名、现有用户列表和静态库中的域名不会被加入或覆盖。新增/删除数量有上限，low 置信度结果不生效。
- 每 6 个月（半年）：调用 DSH AI 调研最新 DNS 拦截数据库，重点检索路由器/防火墙官网、官方社区/论坛和规则库；对每个候选 URL 实际下载校验（必须是 HTTPS、非 HTML、域名/hosts/Adblock/dnsmasq 格式、单源域名数受控、独立 IP 规则不能过多），然后：
  - 生成/更新 `auto-groups.json` 中的 `ai-semiannual` 分组；
  - 广告分组 = `fixed:anti-ad` + `fixed:oisd-small` + 通过校验的新源；高级分组 = `fixed:oisd-big` + 通过校验的新源；
  - 把对应分类切到 `manual` + `ai-semiannual`，调用现有 `update-auto-lists.sh --force` 下载、合并、校验并应用；
  - 更新失败（包括内存不足）时恢复原来的 `auto-groups.json`，保留待重试；失败优先级不会无限循环（固定坏源最多重试一次）。
- 调度：`auto-update-daemon.sh` 每 5 分钟调用 `ai-check.sh`；到期后由 `ai-run.sh` 启动 `ai-worker.mjs`。任务之间有独立锁，并且通过 `/tmp/splm-ai-run.lock` 与智能分流面板的 AI 任务串行，避免两个 DSH 进程同时占用内存。
- 半年报告中的“拦截方案”只作为参考写入报告/卡片；自动应用的仅是经过下载校验的 DNS 数据源和广告/高级分组。DoH/DoT、DNS 强制劫持、视频谨慎模式等会改变网络行为的开关仍由人工决定，不会因 AI 评估自动开启。
- 内存：AI 任务入口要求可用内存 ≥ 200MB；半年更新沿用 `AUTO_UPDATE_MEM_MIN`（默认 300MB）的下载/合并保护。内存不足会自动延后而不是强行执行。
- 状态与报告：`/etc/privacy-panel/ai/state.json`、`rules.json`、`ads.txt` / `custom.txt` / `adv.txt`、`reports/*.json`、`pending-*.json`、`quarterly.next` / `semiannual.next`。`apply-dns.sh` 仅在 `ENABLE_AI_UPDATE=1` 时把三个 AI 列表合并进对应层；隐私/广告/高级/视频各自的开关仍然独立生效。
- 手动操作：页面卡片有“立即运行”按钮（`action=ai_run`，`mode=quarterly|semiannual`），也能查看上次/下次、当前内存、AI 规则数量、上次新增/移除/跳过、半年评估新源和方案。`status` 响应新增 `ai` 对象。
- 安装/升级：`deploy.sh` 会创建 `/etc/privacy-panel/ai`、补齐 `ENABLE_AI_UPDATE=1` 配置；首次运行由 `ai-check.sh` 生成下次时间（季度下次 01:30，半年下次 05:30 且至少两天后）。

## 界面分区

面板入口仍是 `/privacy/`，Cloudflare 隧道路由和 LuCI 入口不变。页面顶部拆成两个
标签页：

- **运营商隐私上传拦截**：A/B 级、DoH、统计、防绕过、最近拦截、域名检测、
  白名单/自定义和运行维护。
- **广告拦截/自定义高级拦截**：广告自动拦截、自定义高级拦截、GitHub Top 10 分组、
  AI 智能规则更新（季度规则补充 / 半年数据库评估）、广告模式切换和特例广告规则。
  页内再分“广告拦截/自定义高级拦截”子标签。

内存 / 开机时序 / 服务守护狗已独立为单独面板，入口 `/guard/`、LuCI“服务 →
时序内存守护狗管理”、外网 `https://systemguard.example.com/`。

三个子项目各自有生效开关：

- `ENABLE_PRIVACY`：运营商隐私上传拦截总开关；关闭后 A/B、DoH、自定义隐私域名
  和运营商 IP 兜底停止生效。
- `ENABLE_ADS_AUTO`：广告自动拦截；关闭后广告自动库和广告特例规则停止生效。
- `ENABLE_ADV_AUTO`：自定义高级拦截；关闭后高级库停止生效。

三者互不依赖；隐私总开关不影响广告/高级，广告开关不影响高级，反之亦然。

## 视频播放谨慎模式与特例规则

DNS 层无法自动判断一次查询来自视频播放还是静态页面，因此提供可手动切换的
两套规则模式（`AD_PROFILE`），切换会重载 dnsmasq/防火墙：

- **日常静态（daily）**：广告库、高级自定义库和自动 IP 按各自分组生效；
  广告特例规则只作用于广告自动库，不作用于高级库。
- **视频播放谨慎（video）**：只使用广告主库，暂停高级自定义库和自动 IP；
  内置放行常见视频平台/播放 CDN 域名，并叠加视频特例规则，以保护视频播放。
- 页面“特例广告规则”可分别按“日常/视频”添加域名、公网 IPv4 或公网 IPv6 的
  **放行/拦截**；同一广告域名/IP 可以日常拦截、视频放行。放行优先；明确添加的视频拦截会覆盖
  内置视频放行。
- 内置视频例外在 `/usr/share/privacy-panel/video-safe-domains.txt`；用户特例在
  `/etc/privacy-panel/ad-rules.json`。IP 特例只接受公网 IPv4/IPv6。

## 按设备自动视频检测（启发式）

`AD_AUTO_VIDEO=1` 时，面板额外运行一个只负责视频谨慎规则的 DNS 实例：

- 第二 dnsmasq 监听 LAN IP 的 `5300` 端口，使用视频谨慎列表（隐私基础清单、
  广告主库、视频内置放行和视频特例；不含高级库、不含自动 IP）。
- `video-detect-daemon.sh` 读取 dnsmasq 查询日志；LAN 设备查询视频 CDN 特征域名
  后，按 DHCP/ARP 映射到 MAC，只给该 MAC 的、发往路由器 DNS 的 53 查询做
  REDIRECT 到 `5300`。
- 最后一次视频查询后保持 `AD_AUTO_VIDEO_TTL` 秒（默认 900 秒），期间相关设备的
  DNS 视图为视频谨慎；无新特征后自动恢复主视图。
- 只影响使用路由器 DNS 的终端；DoH/外部 DNS 不会被强制改道，外部 DNS 终端不会
  触发这套按设备视图。IPv4/IPv6 防火墙 IP 规则仍是全局的，不会因为设备处于
  自动视频视图而单独取消（当前自动 IP 清单为 0 条）。
- 这是确定性启发式，不识别 App 当前页面、网页区域、HTTPS URL 路径，也不能让
  同一域名/IP 在同一设备的不同 API/页面区域使用不同规则；检测到视频 CDN 只说明
  “该设备很可能正在播放”，不保证精确。

## IPv6

- 域名清单通过 `address=/domain/` 拦截，A 和 AAAA 都受影响；不需要单独的 IPv6
  域名清单。
- 自动 IP 清单新增 `ads-auto-ips6.txt`/`adv-auto-ips6.txt` 解析和 `ipset`
  `family inet6` 规则；公网 IPv6 特例可在“特例广告规则”里选择 IPv6。
- IPv6 防火墙使用 `ip6tables` 的 `filter/FORWARD` 链（本内核没有 IPv6 raw 表），
  因此只处理转发到 WAN 的 LAN 入站流量；有 MAC 选择时按 MAC 生效。
- 当前 LAN 的 DHCPv6/RA 都是关闭的，`br-lan` 只有 link-local 地址；这层 IPv6
  支持目前没有实际公网流量，需先启用 LAN IPv6 才会发挥作用。运营商 IP 兜底仍
  只支持 IPv4，DoT 的 IPv6 阻断会随 `BLOCK_DOT` 一起生效。

## 故障记录（2026-12-21）

- 现象：Redmi K50 Pro 等终端在 14:36–14:53 左右访问异常，怀疑与环境里刚启用的
  隐私面板有关。
- 核实：关闭 DNS 强制劫持后，Redmi 的 53 查询仍然出现在本机 dnsmasq 查询日志，
  说明它原本就直接使用路由器 DNS；A 级清单只对遥测域名返回 NXDOMAIN，普通域名
  解析正常。因此这次故障不是面板的域名清单或 DNS 劫持导致。
- 真实原因：Openbox 的自动组 `视频-自动` / `所有-自动` 选中了
  `NiceCloud | 台湾-IEPL-01`，其节点端口在 `120.199.16.96` / `125.94.105.161`
  上多次超时；sing-box 日志出现大量 `dial tcp ...: i/o timeout`。节点恢复后
  延迟约 85 ms，访问恢复。
- 处理：面板默认关闭 DNS 强制劫持（`DNS_HIJACK=0`），A 级清单和 IP 兜底保留；
  这不会降低使用路由器 DNS 的终端（Redmi、华为手机、TGR-W10 等）的域名拦截
  效果，同时避免使用外部 DNS 的终端被改道到 Openbox DNS。如果再次出现“只有
  外网/视频异常”，应先看 Openbox 节点与订阅；`默认-自动` / `国外` 当前走
  香港-01，节点异常时可在 Openbox 面板切换或更新订阅。

## 拦截日志与终端识别

- “最近拦截”每条包含时间、域名、终端名称（来自 DHCP 租约）、IP、MAC；没有
  DHCP 租约时用 ARP 表补 MAC，名称缺失时用 IP/MAC 兜底。
- 只统计 LAN 终端发出的查询，忽略 localhost 内部反向查询和纯 IP/PTR 查询。
- “清理拦截日志”会截断 `/tmp/privacy-panel-dns.log`，当日/日志窗口统计随之
  归零；不会改变域名清单、白名单、防火墙或 dnsmasq 配置。
- 日志自动维护会保留最近查询和已命中的拦截记录，避免日志不断增长。

## 安全边界

- 面板与 LuCI 共用 uhttpd 的 80 端口；本机局域网、Cloudflare 隧道或端口转发
  能让 80 端口可达时，面板也可达。登录使用随机会话 Cookie（HttpOnly、
  SameSite=Strict），密码以加盐 SHA-256 保存。
- 如果路由器通过 Cloudflare 隧道/端口转发把 80 端口暴露到公网，请使用强密码，
  或自行在 uhttpd/防火墙层限制 `/privacy/` 与 `/cgi-bin/privacy` 的来源。
- 面板 API 运行在 root 的 uhttpd CGI 下，因此仅应暴露给可信网络。
- `放行白名单` 只会覆盖本面板生成的 dnsmasq 规则；其他插件（如 ssrplus）
  自己添加到 `/tmp/dnsmasq.d` 的拦截规则不受影响。
- 如果白名单域名对应 IP 仍出现在“运营商 IP 兜底”列表中，防火墙仍会丢弃该 IP；
  需要完全放行时同时关闭 IP 兜底，或从 IP 清单中删除。
- 域名清单的 A/B 级来源是 HaGeZi DNS Blocklists（GPL-3.0）与不翻车本站条目。
  原始许可说明保存在 `/etc/privacy-panel/lists/NOTICE.txt`。

## 改动的系统文件

- `/etc/dnsmasq.conf`：追加 `conf-dir=/etc/privacy-panel/dnsmasq.d`；
  查询日志开启时把单条 `log-facility=` 改为 `/tmp/privacy-panel-dns.log`，
  关闭时恢复原值。dnsmasq 不允许重复的 `log-facility`，因此面板接管这一行。
- `/etc/config/firewall`：增加 `config include 'privacy_panel'`，
  在防火墙重载/开机时调用 `/usr/lib/privacy-panel/firewall.sh`。
- `/etc/privacy-panel/`：配置、清单、密码、dnsmasq 片段、备份。
- `/usr/lib/privacy-panel/`：后端脚本，包含 `update-auto-lists.sh`、
  `auto-update-daemon.sh`、`refresh-auto-catalog.sh`、`video-detect-daemon.sh`。
- `/www/privacy/index.html`、`/www/cgi-bin/privacy`：前端和 JSON API。
- `/usr/lib/lua/luci/controller/privacy.lua`、`view/privacy.htm`：
  LuCI 的“服务 → 拦截控制面板”菜单和 iframe 嵌入页。
- `/www/index.html`：按 Host 把 `privacy.example.com` 引导到 `/privacy/`。
- `/etc/cloudflared/hostnames.txt`、`/etc/cloudflared/tunnels.d/router-tunnel.hosts`：
  登记 `privacy.example.com|80|拦截控制面板`。
- `/etc/init.d/privacy-panel`：日志截断守护 + 自动库更新守护 + 自动视频检测守护。
- `/etc/init.d/privacy-video-dns`：可选的第二 dnsmasq 实例。
- `/usr/share/privacy-panel/auto-sources-ads.txt`：广告自动拦截固定源。
- `/usr/share/privacy-panel/auto-catalog-candidates.json`：GitHub 候选库与文件映射。
- `/usr/share/privacy-panel/auto-groups.default.json`：广告/高级默认分组。
- `/usr/share/privacy-panel/ad-rules.default.json`：广告特例规则默认结构。
- `/usr/share/privacy-panel/video-safe-domains.txt`：视频谨慎模式内置放行域名。
- `/usr/share/privacy-panel/video-trigger-domains.txt`：自动视频检测的 CDN 特征域名。
- `/etc/privacy-panel/video-dnsmasq.conf`、`/etc/privacy-panel/dnsmasq-video.d/`：
  第二 dnsmasq 配置与视频谨慎列表。
- `/etc/privacy-panel/auto-catalog.json`：运行时 GitHub 榜单。
- `/etc/privacy-panel/auto-groups.json`：运行时分组/模式。
- `/etc/privacy-panel/ad-rules.json`：日常/视频两套特例规则。
- `/etc/privacy-panel/auto-sources.txt`：旧版高级自定义源（保留兼容，不再驱动新分组）。
- `/etc/privacy-panel/lists/auto/`：源缓存、合并列表、IP 缓存和更新时间戳。
- `/etc/privacy-panel/lists/ads-auto.txt`、`adv-auto.txt`：合并后的域名清单。
- `/etc/privacy-panel/lists/ads-auto-ips.txt`、`adv-auto-ips.txt`：合并后的 IP 清单。
- `/etc/privacy-panel/lists/ads-auto-ips6.txt`、`adv-auto-ips6.txt`：合并后的
  IPv6 IP 清单。

安装时会把原有的 `firewall`、`dhcp`、`dnsmasq.conf`、`firewall.user`
备份到 `/etc/privacy-panel/backup/<时间戳>/`。

## 安全设计要点

- 任何 dnsmasq 修改都先生成到临时目录，并通过
  `dnsmasq --test` 校验完整配置后才替换；dnsmasq 重启失败会自动回滚。
- 防火墙规则使用独立链 `PRIVACY_RAW`、`PRIVACY_DNS`，每次重写前先删除旧链；
  自动库 IP 使用 `ipset` 集合，规则只匹配 LAN 入站，幂等，可由 fw3 include 重建。
- IP 清单只接受公网 IPv4，拒绝内网、环回、CGNAT、保留地址。
- 域名、MAC、IPv4 均在 API 侧做严格校验；域名必须为 ASCII 小写标签格式。
- 修改清单/规则/开关的表单在 `/tmp` 中做备份，应用失败会恢复。
- 查询日志放在 `/tmp`，超过 2 MB 自动维护：保留最近查询和已命中的拦截记录，
  不会写到闪存；“清理拦截日志”可手动清空并让统计归零。

## 回滚

```sh
# 安装源目录下
./uninstall.sh

# 连同配置、清单、密码和备份一起删除
./uninstall.sh --purge
```

卸载脚本会停用服务、删除 UCI include、移除 iptables 链、恢复
`/etc/dnsmasq.conf` 的 `log-facility` 原值并移除 include 行，最后重启 dnsmasq。
默认保留 `/etc/privacy-panel` 下的配置、清单和备份。

## 已知限制

- 只在手机连接本路由器 Wi-Fi 时生效；切到 4G/5G 不经过路由器。
- DoH 使用 443 端口，只能按域名拦截，无法完全阻断。
- IP 清单数量很少且会变化，更新清单后才会同步新 IP。
- dnsmasq 的域名规则对子域名递归生效；白名单通过更具体的
  `server=/域名/#` 覆盖上级拦截。
- 面板只负责路由器侧配置，不删除手机内的上报组件。
- 面板端口与 LuCI 共用 uhttpd 的 80 端口；如果路由器把 80 端口通过 Cloudflare
  隧道或端口转发暴露到公网，请同样保护面板密码。
