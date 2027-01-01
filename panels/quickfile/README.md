# Quick File Manager 管理面板

Deployed on QWRT (arm64). This panel is the LuCI page plus the quickfile backend and its nginx reverse proxy.

## 版本与来源

- Backend: `quickfile` **v2.0.9-r1**
- LuCI app: `luci-app-quickfile`（源码仓库 <https://github.com/sbwml/luci-app-quickfile>）
- Backend binary source: sbwml 官方 OpenWrt 25.12.7 armv8 固件中的 `quickfile` 包
- License: Apache-2.0
- SHA-256 (`system/bin/quickfile`): `c0b12a8f79e30a4e6457616c228133727f6a08e10fa6872b4f8b019edcbd68e2`
- LuCI 菜单：**系统 → Quick 文件管理**

## 文件映射

| 仓库路径 | 目标路径 |
|---|---|
| `system/bin/quickfile` | `/usr/bin/quickfile` |
| `system/init.d/quickfile` | `/etc/init.d/quickfile` |
| `system/init.d/nginx` | `/etc/init.d/nginx` |
| `system/nginx/nginx.conf` | `/etc/nginx/nginx.conf` |
| `system/nginx/conf.d/quickfile.locations` | `/etc/nginx/conf.d/quickfile.locations` |
| `system/luci/menu.d/luci-app-quickfile.json` | `/usr/share/luci/menu.d/luci-app-quickfile.json` |
| `system/www/luci-static/resources/view/system/quickfile.js` | `/www/luci-static/resources/view/system/quickfile.js` |
| `luci/i18n/quickfile.zh-cn.lmo` | `/usr/lib/lua/luci/i18n/quickfile.zh-cn.lmo` |
| `system/config/uhttpd` | `/etc/config/uhttpd` |

## 依赖

- nginx：面板通过 nginx 把 `/cgi-bin/luci/quickfile*` 代理到
  `/tmp/run/quickfile/quickfile.sock`，其余请求代理到 uhttpd 8080。
  nginx 二进制（本机为 1.30.9）不在仓库中，需要目标机器已安装 nginx。
- uhttpd：`system/config/uhttpd` 把 HTTP 监听改为 `0.0.0.0:8080`，
  由 nginx 接管 80/443。**这会改变路由器原有 LuCI 的访问方式**，部署前请备份。
- `/etc/nginx/certs/uhttpd.crt.pem` 不进仓库；按目标机证书生成：

  ```sh
  mkdir -p /etc/nginx/certs
  openssl x509 -inform DER -in /etc/uhttpd.crt -out /etc/nginx/certs/uhttpd.crt.pem
  ```

  私钥 `/etc/uhttpd.key` 保持本机文件，不要提交。

## 认证桥接

QWRT 的 LuCI 26 使用 `sysauth_sso` cookie；quickfile 只识别
`sysauth_http` / `sysauth_https` / `sysauth`。`system/nginx/nginx.conf` 中的
`map $http_cookie $quickfile_session` 和
`system/nginx/conf.d/quickfile.locations` 中的
`proxy_set_header X-Session-Id $quickfile_session` 负责把会话传给 quickfile。

## 部署步骤（参考）

```sh
# 先备份 /etc/nginx、/etc/config/uhttpd、/etc/init.d
# 按上表复制文件并 chmod
/etc/init.d/uhttpd restart
/etc/init.d/nginx enable
/etc/init.d/nginx start
/etc/init.d/quickfile enable
/etc/init.d/quickfile start
# 清理 LuCI 缓存并重新登录
rm -f /tmp/luci-indexcache.*
/etc/init.d/rpcd restart
```

Cloudflare Tunnel（如使用）：`quickfile.example.com -> http://127.0.0.1:80`。

## 注意

- quickfile 以 `-dir /` 运行（见 `system/init.d/quickfile`），即拥有整机文件系统权限；
  建议按需改小目录，并保持 LuCI 登录口令强度。
- 该面板的 LuCI 页面是一个 iframe，页面本身在 LuCI 内；快速文件管理后端在 unix socket。
- 启动脚本会先创建 `/tmp/run/quickfile`；缺少该目录时 quickfile 无法绑定
  `/tmp/run/quickfile/quickfile.sock`，nginx 会返回 502（2026-12-29 已在实机修复）。
