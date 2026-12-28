module("luci.controller.modem5g", package.seeall)

-- 旧的 “5G 上网卡”（admin/network/modem5g）已合并进 admin/network/x55。
-- 保留此控制器只为兼容旧书签：不进菜单，直接跳转到合并页。
function index()
	entry({"admin", "network", "modem5g"}, call("redirect_merged")).leaf = true
end

function redirect_merged()
	require("luci.http").redirect(require("luci.dispatcher").build_url("admin", "network", "x55"))
end
