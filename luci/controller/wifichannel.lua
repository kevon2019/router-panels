module("luci.controller.wifichannel", package.seeall)

function index()
	entry({"admin", "network", "wifichannel"},
	      template("wifichannel"), _("WiFi 信道修复"), 36).dependent = false
	entry({"admin", "network", "wifichannel", "action"},
	      call("action_wifichannel")).leaf = true
end

function action_wifichannel()
	local sys = require "luci.sys"
	local act = luci.http.formvalue("action") or ""

	local function sh(cmd)
		return (luci.sys.exec(cmd .. " 2>&1") or "")
	end

	if act == "diagnose" then
		sh("/usr/bin/wifi-channel-repair.sh --dry-run")
		luci.http.prepare_content("application/json")
		luci.http.write(sh("cat /var/run/wifi-channel.json 2>/dev/null || echo '{}'"))
		return

	elseif act == "repair" then
		sh("/usr/bin/wifi-channel-repair.sh")
		luci.http.prepare_content("application/json")
		luci.http.write(sh("cat /var/run/wifi-channel.json 2>/dev/null || echo '{}'"))
		return

	elseif act == "setchannel" then
		local radio = (luci.http.formvalue("radio") or ""):gsub("[^%w]", "")
		local ch = tonumber(luci.http.formvalue("channel") or "")
		if radio ~= "" and ch then
			sh("uci set wireless." .. radio .. ".channel=" .. ch)
			sh("uci commit wireless")
			sh("wifi reload")
		end

	elseif act == "restartwifi" then
		sh("wifi reload")

	elseif act == "autorepair" then
		local on = luci.http.formvalue("on") or "0"
		local f = io.open("/etc/crontabs/root", "r")
		local lines = {}
		if f then
			for ln in f:lines() do
				if not ln:find("wifi%-channel%-repair") then
					lines[#lines + 1] = ln
				end
			end
			f:close()
		end
		if on == "1" then
			lines[#lines + 1] = "0 4 * * * /usr/bin/wifi-channel-repair.sh >/dev/null 2>&1"
		end
		local w = io.open("/etc/crontabs/root", "w")
		if w then
			for _, ln in ipairs(lines) do w:write(ln .. "\n") end
			w:close()
		end
		sh("/etc/init.d/cron restart")
	end

	luci.http.redirect(luci.dispatcher.build_url("admin/network/wifichannel"))
end
