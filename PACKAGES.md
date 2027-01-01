# 安装包（IPK / APK）

- 版本：`dsh-tokenplan` 为 `2027.01.01-r1`；其余 17 个既有功能包沿用 `2026.12.29-r1`
- Release：<https://github.com/kevon2019/router-panels/releases/tag/v2027.01.01>
- 构建源：本仓库 `main` 分支（脱敏后的面板/脚本/二进制）；`dsh-tokenplan` 构建自提交 `35d4e408306e76e349e3f9840e18624c0a1bb0e0`，其余 17 个包沿用 `v2026.12.29`（提交 `81556c236274294f56a4384309ddcd3312952270`）
- 适用：QWRT 25.12 / OpenWrt；`.ipk` 供 `opkg`，`.apk` 供 **apk-tools 3**（新版本 OpenWrt）
- APK 签名公钥：[router-panels.rsa.pub](router-panels.rsa.pub)

> 本仓库 `router-panels` 是公开仓库；敏感的路由器备份仓库 `router-backup` 保持私有。
> 安装包只包含面板与系统集成文件，不包含 token、密码、`data.db`、用户配置、运行日志和备份。

## 18 个安装包

> 本 Release 新增 `dsh-tokenplan`（`2027.01.01-r1`）；其余 17 个既有包从 `v2026.12.29` 原样带入，版本保持 `2026.12.29-r1`。

| # | 功能 | 包名 | 架构 | 主要依赖 |
|---|---|---|---|---|
| 1 | CF 隧道管理面板 | `luci-app-cftunnel` | all / noarch | `cloudflared`, `luci-base`, `luci-compat` |
| 2 | DSH 面板 | `luci-app-dsh` | all / noarch | `luci-base`, `luci-compat` |
| 3 | 5G 上网卡管理面板 | `luci-app-5g` | all / noarch | `luci-base`, `luci-compat`, `ppp`, `kmod-ppp`, `kmod-usb-serial-option` |
| 4 | 时序内存守护狗 | `luci-app-memory-guard` | all / noarch | `luci-base`, `luci-compat`, `jq`, `openssl-util` |
| 5 | 拦截控制面板 | `luci-app-privacy-panel` | all / noarch | `luci-base`, `luci-compat`, `luci-app-privacy-adblock`, `jq`, `curl`, `iptables` |
| 6 | 广告/隐私拦截规则 | `luci-app-privacy-adblock` | all / noarch | 数据包，无依赖 |
| 7 | 智能分流控制面板 | `luci-app-smart-proxy` | all / noarch | `luci-base`, `luci-compat`, `luci-app-smart-proxy-apps` |
| 8 | 智能分流应用库 | `luci-app-smart-proxy-apps` | all / noarch | 模块/数据包，无依赖 |
| 9 | Trae AI 工作台 | `luci-app-ai-panel` | all / noarch | `luci-base`, `luci-compat` |
| 10 | Tailscale / v6 管理面板 | `luci-app-v6-access` | all / noarch | `luci-base`, `luci-compat`, `tailscaled`, `jq`, `curl`, `openssl-util` |
| 11 | 路由器全量备份与恢复 | `luci-app-router-backup` | all / noarch | `luci-base`, `luci-compat`, `tar`, `gzip`, `openssl-util`, `jq`, `ubi-utils`, `uboot-envtools`, `mtd` |
| 12 | 负载均衡策略管理 | `luci-app-mwan3-panel` | all / noarch | `luci-base`, `luci-compat`, `mwan3`, `curl`, `iptables` |
| 13 | WiFi 信道一键修复 | `luci-app-wifi-channel` | all / noarch | `luci-base`, `luci-compat`, `iw` |
| 14 | 服务与软件包管理 | `luci-app-sysmanager` | all / noarch | `luci-base`, `luci-compat` |
| 15 | Portainer Docker 管理面板 | `luci-app-docker-panel` | all / noarch | `luci-base`, `luci-compat`, `dockerd` |
| 16 | Quick File Manager | `luci-app-quickfile` | `aarch64_cortex-a53` / noarch | `luci-base`, `luci-compat`, `uhttpd`, `liblzma`, `libgcc1` |
| 17 | File Browser | `filebrowser-panel` | `aarch64_cortex-a53` / noarch | `libc` |
| 18 | DSH Token Plan 订阅面板（DSH 插件） | `dsh-tokenplan` | all / noarch | `libc`；需要目标机已有 DSH 与 web profile |

文件名：

- 17 个既有包：IPK `<包名>_2026.12.29-r1_<all|aarch64_cortex-a53>.ipk`；APK `<包名>-2026.12.29-r1.apk`
- `dsh-tokenplan`：IPK `dsh-tokenplan_2027.01.01-r1_all.ipk`；APK `dsh-tokenplan-2027.01.01-r1.apk`
- 另附 `SHA256SUMS`、`router-panels.rsa.pub`、`packages.json`。

## 安装顺序

以下两组在主包内部有数据/模块依赖，**必须先安装依赖包**：

```sh
# 隐私/拦截：先规则数据，再控制面板
opkg install ./luci-app-privacy-adblock_2026.12.29-r1_all.ipk
opkg install ./luci-app-privacy-panel_2026.12.29-r1_all.ipk

# 智能分流：先应用库模块，再控制面板
opkg install ./luci-app-smart-proxy-apps_2026.12.29-r1_all.ipk
opkg install ./luci-app-smart-proxy_2026.12.29-r1_all.ipk
```

APK 同理（先安装依赖包，或用 `apk add` 同时传入两个本地文件）：

```sh
mkdir -p /etc/apk/keys
cp router-panels.rsa.pub /etc/apk/keys/
apk add ./luci-app-privacy-adblock-2026.12.29-r1.apk
apk add ./luci-app-privacy-panel-2026.12.29-r1.apk
```

> `opkg` 不会自动从下载目录解析同批本地包，其他包请逐个安装；需要依赖包的先装依赖。
> 安装前请备份 `/etc/config`、`/etc/init.d`、`/etc/nginx`、`/www` 与相关运行数据。

## APK 签名

`.apk` 使用 RSA 私钥签名，对应公钥为仓库根目录的 `router-panels.rsa.pub`：

```sh
mkdir -p /etc/apk/keys
cp router-panels.rsa.pub /etc/apk/keys/
apk add ./dsh-tokenplan-2027.01.01-r1.apk
```

不想导入公钥时也可以使用：

```sh
apk add --allow-untrusted ./dsh-tokenplan-2027.01.01-r1.apk
```

要求目标机使用 **apk-tools 3**（`/sbin/apk` 支持 `mkpkg`/`adbsign` 的新版本 OpenWrt）。

## DSH Token Plan 插件包

`dsh-tokenplan` 是 DSH 插件，不是 LuCI 页面；安装后的入口在 DSH Web 的 **设置 → Web 扩展 → Token Plan 订阅**。

- 包内提供 `/usr/bin/dsh-tokenplan-install` 和 `/usr/share/router-panels/dsh-tokenplan/source`；版本为 `2027.01.01-r1`。
- post-install 会自动执行 `dsh plugin --profile web add /usr/share/router-panels/dsh-tokenplan/source`，把 `@local/dsh-tokenplan` 加入现有 web profile 的依赖和 `dsh.profile.bundles`。
- pre-remove 会执行 `dsh plugin --profile web remove @local/dsh-tokenplan`，避免卸载后 DSH profile 残留失效插件。
- 如果目标机没有 DSH，或 web profile 尚未初始化，安装脚本会跳过注册并打印提示；启动 DSH 后执行：

  ```sh
  dsh-tokenplan-install install
  DSH_TOKENPLAN_PROFILE=<profile> dsh-tokenplan-install install
  ```

- 非默认 DSH 安装位置可用 `DSH_HOME`、`DSH_BIN` 覆盖；`dsh-tokenplan-install status` 可查看当前识别结果。
- 安装或卸载后刷新 DSH 页面；若入口未出现，重启 `/etc/init.d/dsh-web`。
- 插件包不包含 DSH/Node 运行时；DSH Web 与 CLI 仍在 `/mnt/apps/dsh`。helper 会根据本机 DSH 环境设置 QWRT 所需的运行时兼容变量。

## 安装后启用

| 包 | 服务与命令 |
|---|---|
| `luci-app-cftunnel` | 先配置 `/etc/config/cloudflared`、`/etc/cloudflared/`，再 `/etc/init.d/cloudflared enable && /etc/init.d/cloudflared start` |
| `luci-app-dsh` | `/etc/init.d/dsh-web enable && /etc/init.d/dsh-web start` |
| `luci-app-5g` | `/etc/init.d/x55proxy enable`、`/etc/init.d/x55-dial enable`；`5g-nosuspend`、`5g-quarantine` 按需 |
| `luci-app-memory-guard` | `/etc/init.d/memory-guard enable && /etc/init.d/memory-guard start` |
| `luci-app-privacy-panel` | `/etc/init.d/privacy-panel enable && /etc/init.d/privacy-panel start`；完整 DNS/防火墙集成见下文 |
| `luci-app-smart-proxy` | `/etc/init.d/redirect-firewall-guard enable && start`；`/etc/init.d/smart-proxy enable && start` |
| `luci-app-ai-panel` | 确认 `/mnt/data/ai-panel/runtime/` 后 `/etc/init.d/ai-panel enable && start` |
| `luci-app-v6-access` | `/etc/init.d/tailscale enable`（自定义 init，替换 `tailscaled` 包同名脚本）；`/etc/init.d/v6-panel enable` |
| `luci-app-router-backup` | 备份/恢复由 LuCI 按钮或 `/usr/sbin/router-*.sh` 触发；`router-restore*`、`router-bin-postflash` 按需 |
| `luci-app-mwan3-panel` | `/etc/init.d/wan-scheduler enable`、`/etc/init.d/mwan3-bootfix enable` |
| `luci-app-docker-panel` | `/etc/init.d/dockerd enable && /etc/init.d/dockerd start` |
| `luci-app-quickfile` | `/etc/init.d/quickfile enable && start`；`/etc/init.d/nginx enable && start` |
| `filebrowser-panel` | `/etc/init.d/filebrowser enable && start` |
| `dsh-tokenplan` | 安装后自动注册到 DSH web profile；刷新 DSH 页面或重启 `/etc/init.d/dsh-web`；状态检查 `/usr/bin/dsh-tokenplan-install status` |
| 其他 | 仅 LuCI 面板/脚本，无独立服务 |

隐私/拦截面板在安装后**不会自动修改防火墙、dnsmasq 或下载清单**。完整启用方式：

```sh
sh /usr/share/router-panels/privacy-panel/source/deploy.sh
```

或按需手动执行 `/usr/lib/privacy-panel/apply-dns.sh`、`/usr/lib/privacy-panel/update-lists.sh`，并配置 firewall include。

## 重放替换与已有配置

这些包直接提供运行时文件，其中若干会覆盖基础包的同名文件：

| 包 | `Replaces`（覆盖的文件归属） |
|---|---|
| `luci-app-cftunnel` | `cloudflared`（`/etc/init.d/cloudflared`） |
| `luci-app-v6-access` | `tailscaled`（`/etc/init.d/tailscale`）、`luci-app-tailscale`（同名控制器/视图） |
| `luci-app-docker-panel` | `dockerd`（`/etc/init.d/dockerd`） |
| `luci-app-quickfile` | `quickfile`（二进制/服务文件）、`nginx`（`/etc/init.d/nginx`） |
| `filebrowser-panel` | `filebrowser`（`/usr/bin/filebrowser`、`/etc/init.d/filebrowser`） |

基础包本身仍保留（例如 `cloudflared`、`dockerd`、`tailscaled`、`nginx`、`filebrowser`），但上述同名 init 文件归属会转移到本包；卸载本包时这些 init 文件会被删除，必要时请重装基础包恢复。

**`/etc/config/*` 不会被直接覆盖。** 默认配置放在 `/usr/share/router-panels/<slug>/defaults/`，安装/升级脚本只在目标文件不存在时复制：

- `/etc/config/x55`（5G）
- `/etc/config/mwan3`（负载均衡）
- `/etc/config/dockerd`（Docker）
- `/etc/config/uhttpd`、`/etc/nginx/nginx.conf`（Quick File Manager）
- `/etc/config/filebrowser`（File Browser）
- 隐私/内存守护的面板配置：仅在缺失时复制 `config.default`

如果目标机已有配置，安装不会覆盖；请自行核对端口、网段、证书、凭据等。

## 运行前置条件（不随包提供）

- DSH 面板：`/mnt/apps/dsh/run-web.sh`
- DSH Token Plan 插件：DSH 运行时（默认 `/mnt/apps/dsh/global/bin/dsh`）及已初始化的 web profile；`dsh-tokenplan` 包本身不包含 Node/DSH
- 5G：`/mnt/apps/node2490/bin/node`（`/usr/bin/node-x55` 包装）、5G 模组驱动
- 智能分流 / v6 / 隐私 AI / AI 工作台：Node 运行时
  - 智能分流、v6：`/mnt/apps/dsh/bin/node`
  - AI 工作台：`/mnt/data/ai-panel/runtime/`（Node 包装、`libmadvfix.so`、`fetch-https-polyfill.cjs`）
- OpenBox：`luci-app-smart-proxy` 的叠加与 `redirect-firewall-guard`
- nginx：`luci-app-quickfile`（二进制不在包内）
- `cloudflared`、`tailscaled`、`dockerd`、`mwan3`、`uhttpd` 由基础包提供
- 路由器备份：`ubi-utils`、`uboot-envtools`、`mtd`；`/mnt/data/router-backup/bin/tools/mkfs.ubifs` 不在包内，需要请放入该路径
- `filebrowser-panel`、`luci-app-quickfile` 的二进制为 aarch64；适用于 aarch64 目标机

## 数据、凭据与脱敏

包内**不包含**：

- `/etc/config/cloudflared`、`/etc/cloudflared/`、隧道 token
- `/etc/config` 中的用户口令/Tunnel token/5G APN 凭据
- `/etc/filebrowser/database.db`、`/mnt/data/*/data.db`、`panel.db`
- `/etc/privacy-panel` 的密码、清单、运行数据
- `/mnt/data/router-backup` 备份、`/etc/filebrowser` 数据库
- Node、OpenBox、nginx、cloudflared、tailscale 等第三方运行时

构建自仓库的**脱敏内容**：本机域名 → `example.com`，内网网段 → `192.168.1.x`，个人姓名 → `router`，5G 用户 → `user=YOUR_X55_USER`，隧道名/UUID 使用占位符。部署后请按实际环境改回；特别检查 `luci/controller/docker.lua` 的 Portainer 地址。

## 校验

```sh
sha256sum -c SHA256SUMS
```

`packages.json` 列出每个包的版本、架构、依赖、替换、文件数、大小以及 ipk/apk 的 SHA-256。

## 已知限制

- 这些包主要面向 QWRT/OpenWrt 的路径和运行时（`/mnt/apps`、`/mnt/data`、LuCI Lua、OpenBox）。通用 OpenWrt 上需要按实际环境调整 Node、nginx、OpenBox、存储路径。
- `luci-app-sysmanager` 使用 `/usr/lib/opkg/info` 的 opkg 数据库；纯 apk 系统上部分功能不可用。
- `filebrowser-panel` 的上游 v2.63.23 已归档，不再接收安全修复；公网暴露前请加 Access 等认证层。
- `luci-app-privacy-panel` 使用 iptables；纯 nftables 系统需要自行适配。
- 卸载覆盖型包后，基础包的同名 init 可能缺失；重装基础包即可恢复。
- `dsh-tokenplan` 的真实服务商额度 API 尚未用云账号/API Key 线上实测；首次使用需在 DSH 页面填入凭据。
