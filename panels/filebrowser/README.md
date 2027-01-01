# File Browser 管理面板

File Browser is a standalone web file manager. It has its own login page and does not use a LuCI menu.

## 版本与来源

- Version: **v2.63.23** (`File Browser v2.63.23/e8a388f8`)
- Source: <https://github.com/filebrowser/filebrowser/releases/tag/v2.63.23>
- Asset: `linux-arm64-filebrowser.tar.gz`
- License: Apache-2.0
- SHA-256 (release tarball): `c55b3450b6ac07ef73b5b49f0b2955a8e755100b71af1df73f9e5d25b12fd27a`
- SHA-256 (`system/bin/filebrowser`): `3dce8e94612fe8dd74343ed0fb34907e61dd3598f6ba0977f089d0d677302665`
- Upstream is archived; v2.63.23 is the last planned release and receives no further security fixes.

## 文件映射

| 仓库路径 | 目标路径 |
|---|---|
| `system/bin/filebrowser` | `/usr/bin/filebrowser` |
| `system/init.d/filebrowser` | `/etc/init.d/filebrowser` |
| `system/config/filebrowser` | `/etc/config/filebrowser` |

## 数据库与管理员账号

`/etc/filebrowser/database.db` **不在仓库中**（包含管理员密码哈希）。部署后创建：

```sh
mkdir -p /etc/filebrowser
/usr/bin/filebrowser -d /etc/filebrowser/database.db config init
/usr/bin/filebrowser -d /etc/filebrowser/database.db users add root '路由器 root 密码' --perm.admin
/etc/init.d/filebrowser enable
/etc/init.d/filebrowser start
```

`system/init.d/filebrowser` 使用 v2.63 的 `--disableExec` / `--baseURL` 参数，
监听 8989，根目录 `/`，`--disable-exec` 关闭命令执行。

## 访问

- 本地：`http://192.168.1.10:8989/`
- Cloudflare Tunnel（如使用）：`filebrowser.example.com -> http://127.0.0.1:8989`
- 面板本身是独立 Web UI；2026-12-29 起本机额外提供 LuCI 内嵌页：
  **系统 → File Browser 文件管理**，iframe 地址 `/filebrowser/`。

### LuCI 内嵌部署补充（2026-12-29）

内嵌页需要以下运行态配置（当前路由器已部署）：

- UCI：`filebrowser.config.base_url='/filebrowser'`
- `/etc/nginx/conf.d/filebrowser.locations`：把同源 `/filebrowser/` 反代到
  `http://127.0.0.1:8989`
- `/usr/share/luci/menu.d/luci-app-filebrowser.json` 与
  `/www/luci-static/resources/view/system/filebrowser.js`
- 服务需设为开机自启（`/etc/init.d/filebrowser enable`）；本机还加入了
  `/etc/boot-orchestrator/defer.list`

独立域名仍可访问，filebrowser 会自动使用 `/filebrowser` 作为 BaseURL。

## 注意

- 默认根目录为 `/`，暴露整个文件系统；请设置强密码，并限制/关闭不必要的外网入口。
- 本项目已归档，不建议在公网长期暴露；必要时加 Cloudflare Access 或其他认证层。
- 2026-12-29 已关闭自助注册（`signup=false`）；管理员账号已改为 `root`，密码为路由器 root 密码（最小密码长度已调到 8 以匹配）。
- 2026-12-29 实机使用 File Browser 官方品牌扩展点隐藏了 v2.63.23 的
  “File Browser is being archived”归档提示：数据库
  `branding.files=/etc/filebrowser/branding`，`custom.css` 用
  `.card:has(a[href="https://github.com/filebrowser/filebrowser#security"]) { display:none }`
  只隐藏管理员全局设置页的提示卡片；未修改二进制/JS，不影响登录与文件功能。
