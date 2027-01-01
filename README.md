# QWRT / OpenWrt 自研工具与面板

本仓库由路由器上的 DSH 定时任务自动同步，内容为部署在本机 QWRT 路由器上的 14 个工具/面板（含 2 个第三方集成管理面板、1 个智能网络管控面板）、LuCI 集成、开机/守护脚本，以及 1 个 DSH 插件。

第 1–14 项和 DSH 插件均提供 `.ipk`（opkg）与 `.apk`（apk-tools 3）安装包，发布在
[Releases v2027.01.01-r2](https://github.com/kevon2019/router-panels/releases/tag/v2027.01.01-r2)。
包清单、依赖、安装顺序、配置保护与运行前置条件见 [PACKAGES.md](PACKAGES.md)；
APK 签名公钥为 [router-panels.rsa.pub](router-panels.rsa.pub)。

## 十四个工具/面板

| # | 工具/面板 | 发布路径 |
|---|---|---|
| 1 | CF 隧道管理面板 | `luci/controller/cftunnel.lua`、`luci/view/cftunnel.htm`、`system/init.d/cloudflared`、`system/bin/cft` |
| 2 | DSH 面板 | `luci/controller/dsh.lua`、`luci/view/dsh.htm`、`system/init.d/dsh-web` |
| 3 | 5G 上网卡管理面板（5G 模组） | `panels/5g/README.md`、`luci/controller/{x55,modem5g}.lua`、`luci/view/{x55,modem5g}.htm`、`system/init.d/{x55proxy,x55-dial,5g-nosuspend,5g-quarantine}`、`system/bin/{x55*,node-x55,5g-band-guard.sh}`、`system/sbin/{5g-probe.sh,5g-quarantine.sh,wan5g-boot-guard.sh}`、`system/config/x55`、`system/hotplug.d/...`、`system/ppp/...` |
| 4 | 时序内存守护狗管理面板 | `panels/memory-guard/` |
| 5 | 拦截控制面板 | `panels/privacy-panel/` |
| 6 | 广告/隐私拦截 | `panels/privacy-panel/`（广告/隐私规则、自动分组、DNS 拦截、视频探测） |
| 7 | 智能网络管控面板 | `luci/controller/netcenter.lua`、`luci/view/netcenter.htm`、`system/bin/netcenter-optimize-worker.lua`、`system/bin/qos-priority.sh`、`system/init.d/qos-priority`、`system/nginx/conf.d/50-netcenter.conf`、`panels/smart-proxy/`（智能分流引擎/应用库）、`system/bin/{wan-scheduler.sh,mwan3-latency.sh,mwan3-bootfix.sh,wifi-channel-repair.sh}`、`system/init.d/{smart-proxy,redirect-firewall-guard,wan-scheduler,mwan3-bootfix}`、`system/sbin/redirect-firewall-guard.sh`、`system/config/{mwan3,qospriority}` |
| 8 | Trae AI 工作台 | `panels/ai-panel/`、`system/init.d/ai-panel` |
| 9 | Tailscale/v6 管理面板 | `panels/v6-access/`、`luci/controller/tailscale.lua`、`luci/view/tailscale.htm`、`system/init.d/{v6-panel,tailscale}` |
| 10 | 路由器全量备份与恢复 | `system/www/luci-static/resources/view/router_backup/overview.js`、`system/libexec/rpcd/luci.router_backup`、`system/luci/menu.d/luci-app-router-backup.json`、`system/rpcd/acl.d/luci-app-router-backup.json`、`system/sbin/router-backup*.sh`、`system/sbin/router-restore*.sh`、`system/sbin/router-bin-*.sh`、`system/init.d/router-restore*`、`system/init.d/router-bin-postflash`、`system/RESTORE-ROUTER*.sh`、`system/router-bin/ubi-*.lua` |
| 11 | 服务与软件包管理 | `luci/controller/sysmanager.lua`、`luci/view/sysmanager.htm`、`system/bin/sysman-scan.sh` |
| 12 | Portainer Docker 管理面板 | `luci/controller/docker.lua`、`system/init.d/dockerd`、`system/config/dockerd` |
| 13 | Quick File Manager 管理面板 | `panels/quickfile/`、`system/bin/quickfile`、`system/init.d/{quickfile,nginx}`、`system/nginx/nginx.conf`、`system/nginx/conf.d/quickfile.locations`、`system/luci/menu.d/luci-app-quickfile.json`、`system/www/luci-static/resources/view/system/quickfile.js`、`luci/i18n/quickfile.zh-cn.lmo`、`system/config/uhttpd` |
| 14 | File Browser 管理面板 | `panels/filebrowser/`、`system/bin/filebrowser`、`system/init.d/filebrowser`、`system/config/filebrowser` |

其他自研内容（iStore/LinkEase 修复、启动与守护等）位于 `luci/` 与 `system/`。

## DSH 插件

- [`plugins/dsh-tokenplan/`](plugins/dsh-tokenplan/)：DSH Token Plan 订阅/额度面板，支持国内 10 家服务商，凭据保存在 DSH 凭据库。离线验证通过；各家云账号/API Key 的线上额度尚未实测，使用前请按插件 README 在页面配置。对应安装包 `dsh-tokenplan` 安装后会自动注册到 DSH web profile；页面支持重置额度统计（清空额度快照和手工额度，保留凭据）。

## 目录

| 路径 | 说明 |
|---|---|
| `panels/privacy-panel/` | 拦截控制面板 + 广告/隐私拦截 |
| `panels/memory-guard/` | 时序内存守护狗管理面板 |
| `panels/smart-proxy/` | 智能分流后端引擎 + 应用库（由 `luci-app-netcenter` 的面板管理） |
| `panels/ai-panel/` | Trae AI 工作台 |
| `panels/v6-access/` | Tailscale/v6 管理面板与 Cloudflare 映射 |
| `panels/5g/` | 5G 上网卡管理面板说明 |
| `panels/quickfile/` | Quick File Manager 管理面板说明 |
| `panels/filebrowser/` | File Browser 管理面板说明 |
| `luci/` | 其余自研 LuCI 控制器与视图 |
| `system/` | 开机编排、守护脚本、init.d、备份/恢复、5G、负载均衡、Docker 等 |

## 脱敏说明

发布前会自动把本机隐私信息替换为占位符，部署时请按实际环境改回：

- 本机域名 → `example.com`（含 Lua 模式里的转义写法）
- 本机内网网段 → `192.168.1.x`
- Cloudflare 隧道名 → `router-tunnel`
- Cloudflare 隧道 UUID → `00000000-0000-0000-0000-000000000000`
- 5G 模组面板登录用户名 → `YOUR_X55_USER`
- 个人姓名 → `router`

以下内容**不发布**：口令、面板密码、token、私钥/证书、数据库、运行日志、备份、个人配置、`x55` 加密密码文件、Cloudflare 隧道 token、面板认证文件、Portainer 容器数据、`mkfs.ubifs`、Node 运行时等第三方二进制；**例外**：Quick File Manager 与 File Browser 两个管理面板自带的官方二进制作为面板本体发布（版本与 SHA256 见各自 README）。

## 安装包（IPK / APK）

- 发布页：<https://github.com/kevon2019/router-panels/releases/tag/v2027.01.01-r2>
- 包清单、依赖、安装顺序、服务启用、`Replaces` 与运行时要求：[PACKAGES.md](PACKAGES.md)
- APK 签名公钥：[router-panels.rsa.pub](router-panels.rsa.pub)（放到 `/etc/apk/keys/`，或使用 `apk add --allow-untrusted`）
- 版本：`luci-app-netcenter` 与 `dsh-tokenplan` 为 `2027.01.01-r2`，其余 13 个既有功能包沿用 `2026.12.29-r1`；共 15 个功能包，每个包同时提供 `.ipk` 与 `.apk`
- 本 Release 新增 `luci-app-netcenter`（吸收旧 `luci-app-smart-proxy`、`luci-app-smart-proxy-apps`、`luci-app-mwan3-panel`、`luci-app-wifi-channel` 的后端，旧四包不再随本 Release 发布）；同步重建 `dsh-tokenplan`（增加重置额度统计按钮）；其余 13 个包与 `v2026.12.29` 相同
- 安装包由本仓库脱敏内容构建，不包含凭据、数据库、运行数据、Node/OpenBox/nginx/cloudflared/tailscale 等运行时
- 安装不会覆盖已有 `/etc/config/*`；默认配置放在 `/usr/share/router-panels/<包>/defaults/`，缺失时才复制
- 部分包通过 `Replaces` 覆盖基础包的同名 init（cloudflared/dockerd/tailscaled/nginx/filebrowser），安装前请备份
- `luci-app-netcenter` 通过 `Replaces` 接管旧四包后端的文件归属；升级前请先卸载旧四包，避免旧 LuCI 控制器残留
- `luci-app-quickfile`、`filebrowser-panel` 含 aarch64 二进制，仅适用于 aarch64；其余为 `all/noarch`
- 隐私/拦截的依赖顺序：先装 `luci-app-privacy-adblock` 再装 `luci-app-privacy-panel`；`luci-app-netcenter` 已包含智能分流应用库，不再需要单独安装 `luci-app-smart-proxy-apps`
- `dsh-tokenplan` 安装时需要目标机已有 DSH 与 web profile；post-install 自动执行 `dsh plugin --profile web add`，卸载前自动移除。未自动注册时运行 `/usr/bin/dsh-tokenplan-install install`

## 安装

- `panels/*` 目录内通常带有各面板自己的 `README.md` 与 `deploy.sh`，请先阅读对应说明，再按目标机器实际路径部署。
- `luci/` 下的文件按仓库内相对路径对应到路由器的 `/usr/lib/lua/luci/...`。
- `system/init.d/` 对应 `/etc/init.d/`，`system/sbin/` 对应 `/usr/sbin/`，`system/bin/` 对应 `/usr/bin/`，`system/libexec/` 对应 `/usr/libexec/`，`system/www/` 对应 `/www/`，`system/nginx/` 对应 `/etc/nginx/`，`system/luci/` 对应 `/usr/share/luci/`；`system/boot-orchestrator/` 对应 `/etc/boot-orchestrator/`；`system/config/`、`system/hotplug.d/`、`system/ppp/` 同理。
- `system/init.d/openbox-fakeip-route` 对应 `/etc/init.d/openbox-fakeip-route`：在纯 TUN 模式下为主表补 `198.19.0.0/16` → `openbox-tun` 的 fake-IP 路由，使路由器自身（如 curl/Node 访问 GitHub）也进入 OpenBox，无需本机代理；启用后 `/etc/init.d/openbox-fakeip-route enable && start`。
- `system/router-bin/` 的 `ubi-check.lua`、`ubi-extract.lua` 需放到 `/mnt/data/router-backup/bin/tools/`；U-Boot `.bin` 备份/刷入还需要该目录有 `mkfs.ubifs`（mtd-utils，未包含在仓库中）。
- 部署前请备份目标机器上的原文件；不同固件版本/服务组合可能需要调整。

## 自动同步

由 DSH 定时任务自动从路由器导出、脱敏并提交，提交信息为 `chore(router): ...`。
