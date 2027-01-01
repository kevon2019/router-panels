module("luci.controller.dsh", package.seeall)

local fs = require "nixio.fs"
local jsonc = require "luci.jsonc"

function index()
	if not fs.access("/mnt/apps/dsh/run-web.sh") then
		return
	end
	entry({"admin", "services", "dsh"}, template("dsh"), _("DeepSeek Harness"), 65)
	entry({"admin", "services", "dsh", "action"}, call("action_dsh")).leaf = true
end

local function trim(s)
	return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function current_url()
	local url = ""
	local f = io.popen("sed -n 's/^dsh web: \\(http[^ ]*token=[^ ]*\\).*/\\1/p' /mnt/apps/dsh/log/web-$(date +%Y%m%d).log 2>/dev/null | tail -1")
	if f then url = f:read("*l") or ""; f:close() end
	if trim(url) == "" then
		local g = io.open("/var/run/dsh-web.url", "r")
		if g then url = g:read("*l") or ""; g:close() end
	end
	return trim(url)
end

function action_dsh()
	local act = luci.http.formvalue("action") or ""
	local function jout(t)
		luci.http.prepare_content("application/json")
		luci.http.write(jsonc.stringify(t))
	end

	if act == "status" then
		local pid = trim(luci.sys.exec("pgrep -f '[b]in.js web' 2>/dev/null | head -n 1") or "")
		local url = current_url()
		local listening = (luci.sys.call("netstat -tln 2>/dev/null | grep -q ':3210 '") == 0)
		jout({
			ok = true,
			running = pid ~= "",
			ready = (pid ~= "" and url ~= "" and listening),
			pid = pid,
			url = url,
		})
		return
	end

	if act == "reload" then
		local path = "/root/.dsh/profiles/web/cordis.patch.yml"
		if not fs.access(path) then
			jout({ ok = false, error = "配置文件不存在: " .. path })
			return
		end
		local rc = luci.sys.call("touch " .. path)
		jout({
			ok = rc == 0,
			rc = rc,
			message = rc == 0 and "已触发 HMR 热重载，约 2 秒后生效" or "触发失败",
		})
		return
	end

	if act == "restart" then
		-- Only restart the DSH service; the router and network stay up.
		luci.sys.exec("nohup /etc/init.d/dsh-web restart >/dev/null 2>&1 </dev/null &")
		jout({ ok = true, message = "已开始重启 DSH 服务，约 1-2 分钟完成" })
		return
	end

	if act == "refresh" then
		-- 刷新/拉取/修复模型配置：校验 profile 配置，修复可修项，并触发热重载
		if not fs.access("/usr/sbin/dsh-models-refresh.sh") then
			jout({ ok = false, message = "缺少脚本 /usr/sbin/dsh-models-refresh.sh" })
			return
		end
		local out = luci.sys.exec("/usr/sbin/dsh-models-refresh.sh 2>&1") or ""
		out = trim(out)
		local parsed = jsonc.parse(out)
		if parsed then
			parsed.ok = parsed.ok == true
			-- 刷新后若 DSH 未就绪则明确告知
			jout(parsed)
		else
			jout({ ok = false, message = "刷新脚本返回异常", raw = out })
		end
		return
	end

	luci.http.redirect(luci.dispatcher.build_url("admin/services/dsh"))
end
