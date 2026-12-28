# 5G 上网卡管理面板（5G 模组面板）

5G 模组管理面板的 LuCI 页面、x55 代理与 5G 拨号/守护脚本已经在本仓库的
`luci/` 与 `system/` 中；本文件是对应的面板说明。

## 主要文件

- LuCI 控制器/视图：`luci/controller/x55.lua`、`luci/controller/modem5g.lua`、
  `luci/view/x55.htm`、`luci/view/modem5g.htm`
- 5G 代理与管理：`system/bin/x55proxy.js`、`x55-status.js`、`x55-at.js`、
  `x55-ctl.sh`、`x55-dial.sh`、`x55-luci.sh`、`node-x55`、`5g-band-guard.sh`
- 服务：`system/init.d/x55proxy`、`x55-dial`、`5g-nosuspend`、`5g-quarantine`
- 探测/守护：`system/sbin/5g-probe.sh`、`5g-quarantine.sh`、`wan5g-boot-guard.sh`
- 配置与热插拔：`system/config/x55`、`system/hotplug.d/net/20-wan5g`、
  `system/hotplug.d/usb/20-x55`、`10-5g-nosuspend`、`05-5g-quarantine`
- PPP：`system/ppp/peers/x55`、`system/ppp/x55-chat`、`system/ppp/x55-off`

## 使用说明

- LuCI 中提供 5G 模组状态/控制页面；x55proxy 对外提供 5G 管理入口
  （部署时可按需映射为 `x55.example.com`，反代到本机端口 9444）。
- `node-x55` 只是 Node 启动封装，**Node 运行时不在仓库中**，按目标机安装。
- 5G 模组的登录用户名、密码、加密密码文件及运行态数据不在仓库中；
  部署时按目标机实际配置填写。
- 5G 相关服务/热插拔文件属于系统级改动，部署前请备份 `/etc/init.d`、`/etc/hotplug.d`、
  `/etc/ppp` 与 `/etc/config/x55`。

本面板的文件已在 `manifest.json` 中随仓库同步，仓库 README 第 3 项也列出。
