module("luci.controller.sysmanager", package.seeall)

local FOCUS = {
	{ "openbox", "Open-Box 代理内核" }, { "openbox-panel", "Open-Box 面板" },
	{ "cloudflared", "Cloudflare 隧道" }, { "dsh-web", "DSH Web 面板" },
	{ "dockerd", "Docker 引擎" }, { "tasks", "iStore 任务服务" },
	{ "x55proxy", "5G 模组反代" }, { "x55-dial", "5G 拨号(旧)" },
	{ "5g-nosuspend", "5G USB 不休眠" }, { "mwan3", "多线负载均衡" },
	{ "uhttpd", "LuCI Web 服务" }, { "dnsmasq", "DNS/DHCP" },
	{ "firewall", "防火墙" }, { "network", "网络" }, { "dropbear", "SSH" }, { "cron", "计划任务" },
	{ "ai-panel", "Trae AI 工作台" }, { "privacy-panel", "拦截控制面板" },
	{ "memory-guard", "时序内存守护狗" }, { "smart-proxy", "智能分流控制面板" },
	{ "v6-panel", "Tailscale/v6 管理面板" }, { "tailscale", "Tailscale 守护" },
	{ "dsh-net-guard", "DSH 断网守护" }, { "dsh-resource-guard", "DSH 资源守护" },
	{ "dsh-disruptive-guard", "DSH 高危操作闸门" },
}

local PROTECT_PKG = {
	["libc"]=1, ["libgcc1"]=1, ["libstdcpp6"]=1, ["busybox"]=1, ["base-files"]=1,
	["netifd"]=1, ["firewall4"]=1, ["nftables-json"]=1, ["dnsmasq"]=1, ["dropbear"]=1,
	["uhttpd"]=1, ["luci-base"]=1, ["luci-lua-runtime"]=1, ["opkg"]=1, ["procd"]=1, ["kernel"]=1,
}
local PROTECT_SVC = { network=1, firewall=1, dnsmasq=1, dropbear=1, uhttpd=1 }
local SIZEFILE = "/tmp/sysman-sizes.txt"

-- 开机自启判定：rc.d 链接、boot-orchestrator 的 core/defer/defer-priority 队列，
-- 以及 boot-orchestrator.sh / boot-failsafe.sh 显式拉起的面板（privacy-panel、smart-proxy）。
local function boot_orchestrated_set()
	local set = {}
	local function add_words(path)
		local f = io.open(path, "r")
		if not f then return end
		for line in f:lines() do
			line = line:gsub("#.*$", "")
			for word in line:gmatch("%S+") do set[word] = true end
		end
		f:close()
	end
	add_words("/etc/boot-orchestrator/core.list")
	add_words("/etc/boot-orchestrator/defer.list")
	add_words("/etc/boot-orchestrator/defer-priority.list")
	for _, path in ipairs({ "/usr/sbin/boot-orchestrator.sh", "/usr/sbin/boot-failsafe.sh" }) do
		local f = io.open(path, "r")
		if f then
			for line in f:lines() do
				local n = line:match("try_start%s+([%w][%w%._%-]*)")
					or line:match("start_svc%s+([%w][%w%._%-]*)")
				if n then set[n] = true end
			end
			f:close()
		end
	end
	local f = io.open("/etc/boot-orchestrator/drop.list", "r")
	if f then
		for line in f:lines() do
			local n = line:match("^%s*([%w][%w%._%-]*)%s*$")
			if n then set[n] = nil end
		end
		f:close()
	end
	return set
end

function index()
	entry({"admin", "system", "services"}, call("show"), _("服务与软件包"), 92).leaf = true
	entry({"admin", "system", "services", "do"}, post("do_action")).leaf = true
end

local function sh(cmd)
	local f = io.popen(cmd .. " 2>/dev/null")
	local out = f and f:read("*a") or ""
	if f then f:close() end
	return out
end

local function human(n)
	if n >= 1073741824 then return string.format("%.2f GB", n/1073741824) end
	if n >= 1048576 then return string.format("%.1f MB", n/1048576) end
	if n >= 1024 then return string.format("%.0f KB", n/1024) end
	return tostring(n) .. " B"
end

-- 一次性从 ubus 取所有运行中的服务
local function running_set()
	local set = {}
	local ok, jsonc = pcall(require, "luci.jsonc")
	if not ok then return set end
	local ok2, obj = pcall(jsonc.parse, sh("ubus call service list"))
	if not ok2 or type(obj) ~= "table" then return set end
	for name, s in pairs(obj) do
		if type(s) == "table" and type(s.instances) == "table" then
			for _, inst in pairs(s.instances) do
				if type(inst) == "table" and inst.running then set[name] = true break end
			end
		end
	end
	return set
end

function show()
	local fs = require "nixio.fs"
	-- nixio.fs.glob 返回的是迭代器（不是表也不是 nil），必须真正遍历才能判断有无 S 链接；
	-- 旧写法 `fs.glob(...) ~= nil` 恒为真，导致所有服务都被显示为“自启 是”。
	local function has_rc_link(name)
		for path in fs.glob("/etc/rc.d/S[0-9]*" .. name) do
			if path then return true end
		end
		return false
	end
	local d = { disks = {}, bigdirs = {}, services = {}, packages = {}, focus_size = {} }

	for _, mp in ipairs({ "/", "/mnt/data", "/tmp" }) do
		local s = luci.util.trim(sh("df -k " .. mp .. " | tail -1"))
		local f = {}
		for v in s:gmatch("%S+") do f[#f+1] = v end
		if #f >= 6 then
			d.disks[#d.disks+1] = { mp = mp, size = tonumber(f[2])*1024, used = tonumber(f[3])*1024,
				avail = tonumber(f[4])*1024, pct = f[5] }
		end
	end

	-- 体积信息来自后台扫描缓存，避免页面里跑 du 拖死 uhttpd
	if fs.access(SIZEFILE) then
		for line in io.lines(SIZEFILE) do
			local p, sz = line:match("^(%S+)%s+(%d+)$")
			if p and sz then
				local e = { path = p, size = tonumber(sz) }
				e.human = human(e.size)
				d.bigdirs[#d.bigdirs+1] = e
			end
		end
	else
		d.sizes_pending = true
	end

	local run = running_set()
	local orch = boot_orchestrated_set()
	-- 任务型/开机型服务：没有常驻进程属正常，改判"就绪"
	local ondemand = {}
	if luci.sys.call("/etc/init.d/tasks task_status >/dev/null 2>&1") == 0 then ondemand.tasks = true end
	if fs.access("/bin/is-opkg") and fs.access("/usr/lib/lua/luci/controller/store.lua") then ondemand.istore = true end
	d.ondemand = ondemand
	local seen = {}
	local function add_svc(name, desc)
		if seen[name] then return end
		seen[name] = 1
		local rc_enabled = has_rc_link(name)
		local orch_enabled = orch[name] and true or false
		d.services[#d.services+1] = { name = name, desc = desc or "", running = run[name] and true or false, ondemand = ondemand[name] and true or false,
			enabled = (rc_enabled or orch_enabled), rc_enabled = rc_enabled, orch = orch_enabled, protect = PROTECT_SVC[name] }
	end
	for _, f in ipairs(FOCUS) do
		if fs.access("/etc/init.d/" .. f[1]) then add_svc(f[1], f[2]) end
	end
	local names = {}
	for name in fs.glob("/etc/init.d/*") do
		local base = name:match("([^/]+)$")
		if base and base:match("^[%w][%w%._%-]*$") and not seen[base] then names[#names+1] = base end
	end
	table.sort(names)
	for _, n in ipairs(names) do add_svc(n, "") end


	-- 重点应用（非系统自带）
	local function readfile(p) local f=io.open(p,"r"); if not f then return "" end local v=f:read("*l") or ""; f:close(); return v end
	local ports = {}
	for line in sh("netstat -tln 2>/dev/null"):gmatch("[^\n]+") do
		local p = line:match(":(%d+)%s")
		if p then ports[p] = true end
	end
	d.apps = {
		{ name="Open-Box 面板", svc="openbox-panel", url="http://192.168.1.254:3036/", note="代理管理面板" },
		{ name="Open-Box 内核", svc="openbox", url="", note="sing-box 内核 + 守护" },
		{ name="CF隧道管理面板", svc="cloudflared", url="/cgi-bin/luci/admin/services/cftunnel", note="隧道与入口管理" },
		{ name="DSH Web 面板", svc="dsh-web", url=readfile("/var/run/dsh-web.url"), note="AI 工作台" },
		{ name="Portainer容器管理面板", svc="dockerd", url="http://192.168.1.254:9000/", note="容器管理" },
		{ name="iStore 应用商店", svc="tasks", url="/cgi-bin/luci/admin/store/pages", note="软件中心" },
		{ name="5G 模组面板", svc="x55proxy", url="https://192.168.225.1/", note="供应商模组面板" },
		{ name="时序内存守护狗管理面板", svc="memory-guard", url="http://192.168.1.254/guard/", port="80", note="内存/开机时序/守护狗" },
		{ name="拦截控制面板", svc="privacy-panel", url="http://192.168.1.254/privacy/", port="80", note="广告/隐私拦截" },
		{ name="智能分流控制面板", svc="smart-proxy", url="http://192.168.1.254:3037/", port="3037", note="智能分流/应用库" },
		{ name="智能网络管控面板", url="/cgi-bin/luci/admin/network/netcenter", note="智能优化/负载均衡/WiFi/QoS/智能分流", panel_only=true },
		{ name="Trae AI工作台", svc="ai-panel", url="http://192.168.1.254:7865/", port="7865", note="轻量 AI 工作台" },
		{ name="Tailscale/v6 管理面板", svc="v6-panel", url="http://192.168.1.254:18444/", port="18444", note="外网访问/CF 映射" },
	}
	for _, a in ipairs(d.apps) do
		a.running = (a.svc and run[a.svc]) and true or false
		a.enabled = (a.svc and has_rc_link(a.svc)) and true or false
		a.port = a.port or a.url:match("192%.168%.111%.254:(%d+)") or a.url:match(":(%d+)/")
		a.port_open = a.port and ports[a.port] or nil
	end
	for _, a in ipairs(d.apps) do if a.svc and ondemand[a.svc] then a.running = true end end

	local q = (luci.http.formvalue("q") or ""):lower()
	d.q = q
	local shown = 0
	local listed = 0
	local total = 0
	for line in sh("opkg list-installed"):gmatch("[^\n]+") do
		total = total + 1
		local name, ver = line:match("^(%S+)%s+%-%s+(%S+)")
		if not name then name, ver = line:match("^(%S+)%s+(%S+)") end
		if name and (q == "" or name:lower():find(q, 1, true)) then
			listed = listed + 1
			if shown < 300 then
				d.packages[#d.packages+1] = { name = name, version = ver or "" }
				shown = shown + 1
			end
		end
	end
	table.sort(d.packages, function(a,b) return a.name < b.name end)
	d.pkgcount = #d.packages
	d.total_pkgs = total
	d.limit_hit = (listed > 300)

	for _, f in ipairs(d.disks) do f.size_h = human(f.size); f.used_h = human(f.used); f.avail_h = human(f.avail) end
	d.msg = luci.http.formvalue("msg") or ""
	d.token = luci.dispatcher.context.authtoken
	luci.template.render("sysmanager", d)
end

function do_action()
	local what = luci.http.formvalue("do") or ""
	local name = luci.http.formvalue("name") or ""
	local act  = luci.http.formvalue("act") or ""
	local msg = "操作完成"

	if what == "svc" then
		if not name:match("^[%w][%w%._%-]*$") then msg = "非法服务名"
		elseif (act == "stop" or act == "disable") and PROTECT_SVC[name] then
			msg = "已阻止：对 " .. name .. " 执行 " .. act .. " 会断网/失联"
		elseif act:match("^[%a]+$") and (act == "start" or act == "stop" or act == "restart" or act == "enable" or act == "disable") then
			local rc = luci.sys.call("/etc/init.d/" .. name .. " " .. act .. " >/tmp/sysman.log 2>&1")
			msg = string.format("%s %s：%s", name, act, rc == 0 and "成功" or ("失败(rc=" .. rc .. ")"))
		else msg = "未知动作" end
	elseif what == "pkg" then
		if not name:match("^[%w%+%-%.]+$") then msg = "非法包名"
		elseif PROTECT_PKG[name] or name:match("^kmod%-") then msg = "已阻止：受保护的基础包"
		elseif act == "remove" then
			local rc = luci.sys.call("opkg remove " .. name .. " >/tmp/sysman.log 2>&1")
			msg = string.format("卸载 %s：%s", name, rc == 0 and "成功" or ("失败(rc=" .. rc .. "，见 /tmp/sysman.log)"))
		end
	elseif what == "clean" then
		if act == "opkg" then luci.sys.call("opkg clean >/dev/null 2>&1"); msg = "已清理 opkg 下载缓存"
		elseif act == "tmp" then luci.sys.call("rm -rf /tmp/luci-* /tmp/opkg-* /tmp/*.ipk >/dev/null 2>&1"); msg = "已清理 /tmp 临时文件"
		elseif act == "docker" then msg = "Docker 清理：" .. luci.util.trim(sh("docker system prune -af 2>&1 | tail -1"))
		elseif act == "scan" then
			luci.sys.call("(/usr/bin/sysman-scan.sh >/dev/null 2>&1 &)")
			msg = "体积扫描已在后台开始，约 20 秒后刷新本页查看"
		end
	end

	luci.http.redirect(luci.dispatcher.build_url("admin", "system", "services") .. "?msg=" .. luci.util.urlencode(msg))
end
