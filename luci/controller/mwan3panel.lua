module("luci.controller.mwan3panel", package.seeall)

function index()
	entry({"admin", "network", "mwan3panel"},
	      template("mwan3panel"), _("负载均衡策略"), 35).dependent = false

	entry({"admin", "network", "mwan3panel", "action"},
	      call("action_mwan3")).leaf = true
end

function action_mwan3()
	local act = luci.http.formvalue("action") or ""

	local function sh(cmd)
		return (luci.sys.exec(cmd .. " 2>&1") or "")
	end

	if act == "status" then
		luci.http.prepare_content("application/json")
		luci.http.write(sh("cat /var/run/mwan3-latency.json 2>/dev/null || echo '{}'"))
		return

	elseif act == "probe" then
		sh("/usr/bin/mwan3-latency.sh")
		luci.http.prepare_content("application/json")
		luci.http.write(sh("cat /var/run/mwan3-latency.json 2>/dev/null || echo '{}'"))
		return

	elseif act == "setpolicy" then
		local p = luci.http.formvalue("policy") or "balanced"
		if p == "Wan10010_only" or p == "Wan10086_only" or p == "balanced" then
			sh("uci set mwan3.default_rule.use_policy=" .. p)
			sh("uci commit mwan3")
			sh("mwan3 restart")
		end

	elseif act == "setweight" then
		local i = (luci.http.formvalue("iface") or ""):gsub("[^%w]", "")
		local w = tonumber(luci.http.formvalue("weight") or "")
		if i ~= "" and w and w >= 1 and w <= 10 then
			sh("uci set mwan3." .. i .. "_m1.weight=" .. w)
			sh("uci commit mwan3")
			sh("mwan3 restart")
		end

	elseif act == "restart" then
		sh("/etc/init.d/mwan3 restart")

	elseif act == "autolatency" then
		local on = luci.http.formvalue("on") or "0"
		local f = io.open("/etc/crontabs/root", "r")
		local lines = {}
		if f then
			for ln in f:lines() do
				-- 真正的调度器是 wan-scheduler.sh；同时清掉旧 mwan3-latency 入口，
				-- 避免开关只改到兼容入口、实际每分钟任务仍在跑。
				if not ln:find("mwan3%-latency") and not ln:find("wan%-scheduler") then
					lines[#lines + 1] = ln
				end
			end
			f:close()
		end
		if on == "1" then
			lines[#lines + 1] = "* * * * * /usr/bin/wan-scheduler.sh >/dev/null 2>&1"
		end
		local w = io.open("/etc/crontabs/root", "w")
		if w then
			for _, ln in ipairs(lines) do w:write(ln .. "\n") end
			w:close()
		end
		sh("/etc/init.d/cron restart")
	end

	luci.http.redirect(luci.dispatcher.build_url("admin/network/mwan3panel"))
end
