module("luci.controller.cftunnel", package.seeall)
local fs = require "luci.fs"

local DIR = "/etc/cloudflared/tunnels.d/"

local function sh(cmd)
	local out = luci.sys.exec(cmd .. " 2>&1") or ""
	return out
end

local function sanitize(name)
	return (name or ""):gsub("[^%w%-%_%.]", "")
end

function index()
	entry({"admin", "services", "cftunnel"},
	      template("cftunnel"), _("CF隧道管理面板"), 60).dependent = false

	entry({"admin", "services", "cftunnel", "action"},
	      call("action_cftunnel")).leaf = true
end

function action_cftunnel()
	local act = luci.http.formvalue("action") or ""

	if act == "start" or act == "stop" or act == "restart" then
		sh("/etc/init.d/cloudflared " .. act)

	elseif act == "repair" then
		sh("/usr/bin/cf-repair.sh")

	elseif act == "add" then
		local name  = sanitize(luci.http.formvalue("name"))
		local token = (luci.http.formvalue("token") or ""):gsub("%s", "")
		local hosts = luci.http.formvalue("hosts") or ""
		if name ~= "" and token ~= "" then
			sh("mkdir -p " .. DIR)
			local f = io.open(DIR .. name .. ".token", "w")
			if f then f:write(token .. "\n"); f:close() end
			local g = io.open(DIR .. name .. ".hosts", "w")
			if g then g:write(hosts); g:close() end
		end

	elseif act == "use" then
		local name = sanitize(luci.http.formvalue("name"))
		if name ~= "" and fs.access(DIR .. name .. ".token") then
			sh("cp " .. DIR .. name .. ".token /tmp/.cf_tok && " ..
			   "uci set cloudflared.config.token=\"$(cat /tmp/.cf_tok)\" && " ..
			   "uci commit cloudflared && rm -f /tmp/.cf_tok")
			sh("cp " .. DIR .. name .. ".hosts /etc/cloudflared/hostnames.txt 2>/dev/null")
			sh("echo " .. name .. " > /etc/cloudflared/active")
			sh("/etc/init.d/cloudflared restart")
		end

	elseif act == "del" then
		local name = sanitize(luci.http.formvalue("name"))
		if name ~= "" then
			sh("rm -f " .. DIR .. name .. ".token " .. DIR .. name .. ".hosts")
		end
	elseif act == "verify" then
		local name = sanitize(luci.http.formvalue("name"))
		local out
		if name ~= "" then
			out = sh("/usr/bin/cf-verify.sh " .. name)
		else
			out = sh("/usr/bin/cf-verify.sh --all")
		end
		luci.http.prepare_content("application/json")
		luci.http.write(out)
		return

	elseif act == "repair_one" then
		local name = sanitize(luci.http.formvalue("name"))
		local out = "{\"ok\":false,\"reason\":\"缺少隧道名\"}"
		if name ~= "" then out = sh("/usr/bin/cf-repair-one.sh " .. name) end
		luci.http.prepare_content("application/json")
		luci.http.write(out)
		return

	elseif act == "repair_all" then
		sh("/usr/bin/cf-repair.sh")
		local out = sh("cat /tmp/cf-repair.log")
		local v = sh("cat /tmp/cf-verify-result.json")
		luci.http.prepare_content("application/json")
		luci.http.write("{\"verify\":" .. (v ~= "" and v or "[]") .. ",\"log\":\"" .. out:gsub("\\", "\\\\"):gsub("\"", "\\\""):gsub("%s*$", "") .. "\"}")
		return

	elseif act == "host_list" then
		luci.http.prepare_content("application/json")
		luci.http.write(sh("/usr/bin/cf-host.sh list"))
		return

	elseif act == "host_verify" then
		local h = (luci.http.formvalue("host") or ""):gsub("[^%w%.%-]", "")
		luci.http.prepare_content("application/json")
		luci.http.write(sh("/usr/bin/cf-host.sh verify " .. h))
		return

	elseif act == "host_repair" then
		local h = (luci.http.formvalue("host") or ""):gsub("[^%w%.%-]", "")
		luci.http.prepare_content("application/json")
		luci.http.write(sh("/usr/bin/cf-host.sh repair " .. h))
		return

	elseif act == "host_add" then
		local h = (luci.http.formvalue("host") or ""):gsub("%s", "")
		local p = (luci.http.formvalue("port") or ""):gsub("%s", "")
		local d = (luci.http.formvalue("desc") or ""):gsub("%s", " ")
		luci.http.prepare_content("application/json")
		luci.http.write(sh("/usr/bin/cf-hosts-edit.sh save '" .. h .. "' '" .. p .. "' '" .. d .. "'"))
		return

	elseif act == "host_del" then
		local h = (luci.http.formvalue("host") or ""):gsub("[^%w%.%-]", "")
		luci.http.prepare_content("application/json")
		luci.http.write(sh("/usr/bin/cf-hosts-edit.sh delete " .. h))
		return

	elseif act == "host_edit_list" then
		luci.http.prepare_content("application/json")
		luci.http.write(sh("/usr/bin/cf-hosts-edit.sh list"))
		return

	elseif act == "verify_all_hosts" then
		luci.http.prepare_content("application/json")
		luci.http.write(sh("/usr/bin/cf-verify-hosts.sh"))
		return

	elseif act == "router_auth_sync" then
		local pw = (luci.http.formvalue("password") or ""):gsub("[\r\n]", "")
		if pw == "" then
			luci.http.prepare_content("application/json")
			luci.http.write('{"ok":false,"message":"请输入当前路由器 root 密码"}')
			return
		end
		local fh = io.open("/tmp/cf-router-auth.pw", "w")
		if not fh then
			luci.http.prepare_content("application/json")
			luci.http.write('{"ok":false,"message":"无法创建临时密码文件"}')
			return
		end
		fh:write(pw)
		fh:close()
		luci.sys.exec("chmod 600 /tmp/cf-router-auth.pw")
		luci.sys.exec("rm -f /tmp/cf-router-auth-sync.result /tmp/cf-router-auth-sync.result.tmp /tmp/cf-router-auth-sync.done /tmp/cf-router-auth-sync.err")
		local cmd = "( /usr/bin/cf-router-auth-sync.sh /tmp/cf-router-auth.pw > /tmp/cf-router-auth-sync.result.tmp 2>/tmp/cf-router-auth-sync.err; mv /tmp/cf-router-auth-sync.result.tmp /tmp/cf-router-auth-sync.result; touch /tmp/cf-router-auth-sync.done; rm -f /tmp/cf-router-auth.pw ) >/dev/null 2>&1 &"
		luci.sys.exec(cmd)
		luci.http.prepare_content("application/json")
		luci.http.write('{"ok":true,"started":true,"message":"已开始同步"}')
		return

	elseif act == "router_auth_sync_status" then
		local out
		if fs.access("/tmp/cf-router-auth-sync.done") then
			out = sh("cat /tmp/cf-router-auth-sync.result 2>/dev/null")
			if out == "" then
				local err = sh("tail -c 800 /tmp/cf-router-auth-sync.err 2>/dev/null")
				err = err:gsub("\\", "\\\\"):gsub("\"", "\\\""):gsub("\n", "\\n"):gsub("\r", "")
				out = "{\"ok\":false,\"message\":\"同步脚本没有返回结果\",\"log\":\"" .. err .. "\"}"
			end
		else
			out = "{\"running\":true}"
		end
		luci.http.prepare_content("application/json")
		luci.http.write(out)
		return

	end

	luci.http.redirect(luci.dispatcher.build_url("admin/services/cftunnel"))
end
