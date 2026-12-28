# 内存 / 开机时序 / 服务守护狗

本模块补在 QWRT 现有的 `boot-orchestrator` 与 `dsh-resource-guard` 之上，
不替换网络、Wi-Fi、mwan3 或原有重任务闸门。

## 解决的问题

1. **内存水位可见**：每 15 秒采样 `MemAvailable` / `SwapFree` / load，写入
   `/root/boot-logs/memory-guard.log`（2 MB 自动轮转）。
2. **自动更新门槛**：隐私面板自动库更新门槛由 250 MB 提高到 300 MB，且可在
   时序内存守护狗管理面板中调整 `/etc/privacy-panel/config` 的
   `AUTO_UPDATE_MEM_MIN`。
3. **启动队列智能暂停/续跑**：开机延后队列在 `MemAvailable < DEFER_MIN_MB`、
   `SwapFree < SWAP_MIN_MB` 或 load 过高时暂停；恢复并稳定到 `RESUME_MB` 后
   自动调用 `/usr/sbin/boot-resume-defer.sh` 续跑。
4. **页缓存回收**：内存紧张/紧急时最多每 5 分钟对齐执行一次
   `sync; echo 1 > /proc/sys/vm/drop_caches`，只回收页缓存，不动进程内存。
5. **服务看护狗**：对 `WATCH_SERVICES` 中的 procd 服务做轻量看护；掉线才拉起，
   单服务 600 秒冷却 + 每小时重启上限，避免“守护风暴”。默认看护
   uhttpd / dnsmasq / dropbear / privacy-panel / v6-panel / istore-health /
   memory-guard。
6. **开机时序自愈**：修复了 `boot-orchestrator` 陈旧 flock 导致 procd 每 5 秒
   反复重启的问题；编排器、boot-watchdog、memory-guard 的启动命令与 sleep
   子进程都会关闭继承的锁 fd；守护狗还会在确认“服务未运行且锁没有存活持有者”
   时清理陈旧锁。
7. **启动队列内存门槛**：`boot-orchestrator` 与续跑脚本改为读取
   `/etc/memory-guard/config`，默认队列门槛：内存 > 200 MB、Swap > 80 MB、
   load < 6；可在面板调整。

## 管理面板

- 面板名称：**时序内存守护狗管理面板**
- 内网入口：`http://192.168.1.254/guard/`
- 外网入口：`https://systemguard.example.com/`（Cloudflare Tunnel）
- LuCI：服务 → 时序内存守护狗管理（iframe 内嵌 `/guard/`）
- 登录：与拦截控制面板共用密码（读取 `/etc/privacy-panel/passwd`），
  使用独立 `sg_session` HttpOnly 会话，不依赖 `pp_session`。
- 旧地址 `http://192.168.1.254/privacy/#guard` 会自动跳转到 `/guard/`。

面板内容：

- 可用内存 / Swap / load / 开机时长、最近水位曲线。
- 可选择最近的开机日志，查看关键阶段、`+秒` 耗时和启动事件。
- 核心链路 / 延后队列 / 人工阶段 / 离线服务的分层和 procd 运行状态。
- 开机服务分层中可逐项开关延后项的下次开机启停（自动备份 `defer.list` /
  `drop.list`；核心链路和人工阶段固定项不可开关）。
- 当前 RSS Top 进程、procd 服务实例 RSS。
- 阈值表单：自动更新门槛、SOFT/HARD/CRITICAL、Swap 下限、队列暂停/续跑门槛、
  采样间隔、load 上限、看护列表、四个开关（总开关、自动续跑、自动回收、服务看护）。
- 服务看护逐项开关、添加看护服务、保存看护列表。
- 一键优化：一键优化全部 / 一键优化内存 / 一键优化开机时序 / 一键优化守护狗。
  其中开机优化会备份并把无 init 脚本的延后项移入 `drop.list`。
- 操作按钮：保存阈值、立即释放页缓存、暂停/继续启动队列、重启守护狗。

## 外网入口

DNS 已增加显式代理 CNAME：
`systemguard.example.com -> 00000000-0000-0000-0000-000000000000.cfargotunnel.com`。

Cloudflare Tunnel `router-tunnel` 已加入以下 ingress（路由到 `127.0.0.1:80`）：

- `systemguard.example.com` + `^/$`（`/www/index.html` 会跳到 `/guard/`）
- `systemguard.example.com` + `^/guard(/.*)?$`
- `systemguard.example.com` + `^/cgi-bin/guard$`

外网入口脚本：`node /root/dsh-ws1/memory-guard/cf-systemguard.js`。
它会读取 `/mnt/data/v6-access/cloudflare.env`，备份远端 ingress 到
`/mnt/data/v6-access/backups/`，再更新活动隧道配置和本地
`/etc/nexa-signal/cloudflared-ingress-backup.json`，并确保 DNS CNAME 存在。

## 文件

| 文件 | 作用 |
|---|---|
| `/usr/lib/memory-guard/daemon.sh` | 常驻采样、暂停/续跑、页缓存回收、服务看护、陈旧锁自愈 |
| `/usr/lib/memory-guard/status.sh` | 生成面板所需 JSON |
| `/usr/lib/memory-guard/control.sh` | 阈值校验与写入、控制动作、开机服务单项开关、一键优化 |
| `/usr/lib/memory-guard/common.sh` | 配置、阈值、日志公共函数 |
| `/etc/memory-guard/config` | 运行时配置 |
| `/etc/init.d/memory-guard` | procd 服务，START=30 |
| `/usr/lib/lua/luci/controller/memoryguard.lua` | LuCI 菜单入口 |
| `/usr/lib/lua/luci/view/memoryguard.htm` | LuCI 内嵌页 |
| `/www/guard/index.html` | 独立管理面板 |
| `/www/cgi-bin/guard` | 独立面板 JSON API 与登录会话 |
| `/www/index.html` | `systemguard.example.com` 根路径跳转到 `/guard/` |
| `/root/dsh-ws1/memory-guard/cf-systemguard.js` | 添加/刷新 CF Tunnel 外网 ingress |
| `/root/boot-logs/memory-guard.log` | 水位与事件日志（2 MB 轮转） |
| `/root/boot-logs/memory-guard.err` | daemon 标准错误 |
| `/var/run/memory-guard/state` | 最近一次水位状态 |

## 安装

```sh
sh /root/dsh-ws1/memory-guard/deploy.sh
```

部署脚本会保留已有 `/etc/memory-guard/config`，把 `memory-guard` 加入
`/etc/boot-orchestrator/core.list`（避免被 `boot-enforce` 在下次开机时移出
rc.d），安装 `/guard/` 与 `/cgi-bin/guard`，并在隐私面板配置中补
`AUTO_UPDATE_MEM_MIN=300`。外网 ingress 需要额外执行一次
`node /root/dsh-ws1/memory-guard/cf-systemguard.js`。

## 与现有守护的关系

- `dsh-resource-guard`：仍负责黑匣子、32 MB 预留和 < 80 MB 紧急刹车；
  本模块不重复杀进程。
- `boot-watchdog`：仍负责 Wi-Fi / WAN / mwan3 / Cloudflare / DSH / OpenBox；
  本模块默认只额外看护管理入口和自身。
- `boot-orchestrator`：仍负责核心链路与延后队列顺序；本模块只提供内存门槛与
  暂停/续跑信号，以及启动后的服务看护和时序自愈。
