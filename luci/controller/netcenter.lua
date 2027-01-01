module("luci.controller.netcenter", package.seeall)

local jsonc = require "luci.jsonc"
local fs    = require "nixio.fs"

local WANS = { "Wan10010", "Wan10086", "Wan5G" }
local CLASSES = { "high", "video", "bulk" }

function index()
	entry({"admin", "network", "netcenter"}, template("netcenter"), _("智能网络管控面板"), 33).dependent = false
	entry({"admin", "network", "netcenter", "action"}, call("action_netcenter")).leaf = true
end

local function trim(s)
	return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function sh(cmd)
	return trim(luci.sys.exec(cmd .. " 2>/dev/null") or "")
end

local function jout(t)
	luci.http.prepare_content("application/json")
	luci.http.write(jsonc.stringify(t))
end

local function parse_json(txt)
	if type(txt) ~= "string" or txt == "" then return nil end
	local ok, v = pcall(jsonc.parse, txt)
	if ok and type(v) == "table" then return v end
	return nil
end

local function read_json(path)
	local ok, data = pcall(fs.readfile, path)
	if not ok then return nil end
	return parse_json(data)
end

local function dev_of(w)
	local d = sh("ifstatus " .. w .. " 2>/dev/null | jsonfilter -e '@.l3_device'")
	if d ~= "" then return d end
	local map = { Wan10010 = "pppoe-Wan10010", Wan10086 = "pppoe-Wan10086", Wan5G = "usb0" }
	return map[w] or ""
end

local function redirect_tab(tab)
	luci.http.redirect(luci.dispatcher.build_url("admin/network/netcenter") .. "?tab=" .. tab)
end

-- ===== overview data =====

local function wan_info()
	local j = read_json("/var/run/wan-scheduler.json") or read_json("/var/run/mwan3-latency.json")
	local uci = require("luci.model.uci").cursor()
	local out = {
		policy = uci:get("mwan3", "default_rule", "use_policy") or "",
		updated = j and j.updated or "",
		ifaces = {},
	}
	if j and j.ifaces then
		for _, i in ipairs(j.ifaces) do
			out.ifaces[#out.ifaces + 1] = {
				name = i.name,
				dev = i.dev,
				state = i.state or "",
				mwan3 = i.mwan3 or "",
				rtt = i.domRttMs or 0,
				loss = i.lossPct or 0,
				weight = i.weight or 0,
			}
		end
	end
	return out
end

local function wifi_info()
	local uci = require("luci.model.uci").cursor()
	local scan = read_json("/var/run/wifi-channel.json")
	local current = {}
	for _, r in ipairs({ "wifi0", "wifi1", "wifi2" }) do
		current[#current + 1] = {
			radio = r,
			channel = uci:get("wireless", r, "channel") or "",
			band = uci:get("wireless", r, "band") or "",
			htmode = uci:get("wireless", r, "htmode") or "",
		}
	end
	return { scan = scan, current = current }
end

local function split_info()
	local health = parse_json(sh("curl -sS --max-time 5 http://127.0.0.1:3037/api/health"))
	local out = {
		ok = health ~= nil and health.ok == true,
		service = health and health.service or "",
		version = health and health.version or "",
		uptime = health and health.uptime or 0,
		engine = "",
		audit_ok = false,
		audit_available = false,
		openbox_running = false,
		conflicts = {},
		warnings = {},
		summary = "",
	}
	local token = trim(sh("cat /var/run/splm-sso.token"))
	if out.ok and token:match("^[0-9a-fA-F]+$") then
		local cmd = "umask 077; curl -sS --max-time 8 -c /tmp/netcenter-sp.cookie " ..
			"'http://127.0.0.1:3037/api/sso?token=" .. token .. "' -o /dev/null 2>/dev/null; " ..
			"curl -sS --max-time 8 -b /tmp/netcenter-sp.cookie http://127.0.0.1:3037/api/summary 2>/dev/null; " ..
			"rm -f /tmp/netcenter-sp.cookie"
		local summary = parse_json(sh(cmd))
		if summary then
			local audit = summary.engineAudit or {}
			local imp = summary.engineImports and summary.engineImports.openbox or {}
			local counts = imp.counts or {}
			out.engine = summary.activeEngine or ""
			out.audit_ok = audit.ok == true
			out.audit_available = true
			out.openbox_running = audit.openboxRunning == true
			out.conflicts = audit.conflicts or {}
			out.warnings = audit.warnings or {}
			out.summary = audit.summary or ""
			out.enabled_items = counts.enabledItems
			out.target_groups = counts.targetGroups
			out.route_rules = counts.routeRules
		end
	end
	return out
end

-- ===== QoS =====

local function qos_status_payload()
	local uci = require("luci.model.uci").cursor()
	local function uget(sec, opt) return uci:get("qospriority", sec, opt) end
	local wans = {}
	for _, w in ipairs(WANS) do
		local d = dev_of(w)
		local up = sh("ifstatus " .. w .. " 2>/dev/null | jsonfilter -e '@.up'") == "true"
		local qdisc, bw = "", ""
		if d ~= "" then
			qdisc = sh("tc qdisc show dev " .. d .. " 2>/dev/null | head -n 1")
			bw = qdisc:match("bandwidth%s+([^%s]+)") or ""
		end
		wans[#wans + 1] = {
			name = w, dev = d, up = up,
			upload_mbps = uget(w, "upload_mbps") or "100",
			qdisc = qdisc, bandwidth = bw,
		}
	end

	local classes = {}
	for _, c in ipairs(CLASSES) do
		classes[c] = {
			enabled = uget(c, "enabled") == "1",
			ports = uget(c, "ports") or "",
		}
	end

	local lines = tonumber(sh("iptables -t mangle -S QOS_DSCP 2>/dev/null | wc -l")) or 0
	local ecm_on = (luci.sys.call("test -d /sys/module/ecm") == 0)
	local function readnum(path)
		return tonumber(sh("cat " .. path .. " 2>/dev/null")) or 0
	end
	local accel = {
		ecm = ecm_on,
		ppe4 = readnum("/sys/kernel/debug/ecm/ecm_ppe_ipv4/accelerated_count"),
		ppe6 = readnum("/sys/kernel/debug/ecm/ecm_ppe_ipv6/accelerated_count"),
		sfe4 = readnum("/sys/kernel/debug/ecm/ecm_sfe_ipv4/accelerated_count"),
		sfe6 = readnum("/sys/kernel/debug/ecm/ecm_sfe_ipv6/accelerated_count"),
	}
	local enabled = uget("main", "enabled") == "1"
	local shaping = uget("main", "shaping") == "1"
	local warnings = {}
	if enabled and shaping and ecm_on then
		warnings[#warnings + 1] = "硬件加速（ECM/PPE）正在运行：Linux CAKE 整形只能覆盖未加速流量；DSCP 优先级由 ECM 的 DSCP 分类器尝试透传到硬件。要整形全部流量，请先关闭硬件加速。"
	elseif enabled and not shaping then
		warnings[#warnings + 1] = "QoS 已启用但未开启上传整形：仅做优先级/公平队列标记，不会限制上传带宽。"
	elseif enabled and shaping then
		warnings[#warnings + 1] = "上传整形已开启：每个 WAN 的上传速度请按真实上行带宽填写，填大了整形无效，填小了会压速度。"
	end
	if not enabled then
		warnings[#warnings + 1] = "QoS 当前未启用。"
	end
	if uget("main", "accel_off") == "1" and ecm_on then
		warnings[#warnings + 1] = "配置要求关闭硬件加速，但 ECM 仍在运行（可能被手动启动）；可再点一次“关闭硬件加速”。"
	end

	return {
		ok = true,
		enabled = enabled,
		shaping = shaping,
		overhead = uget("main", "overhead") or "22",
		accel_off = uget("main", "accel_off") == "1",
		config = {
			enabled = enabled,
			shaping = shaping,
			overhead = uget("main", "overhead") or "22",
			accel_off = uget("main", "accel_off") == "1",
			high_clients = uget("main", "high_clients") or "",
			low_clients = uget("main", "low_clients") or "",
		},
		wans = wans,
		classes = classes,
		dscp_rules = lines > 0 and (lines - 1) or 0,
		accel = accel,
		warnings = warnings,
	}
end

local function valid_ports(s)
	local specs = 0
	for spec in tostring(s or ""):gmatch("%S+") do
		specs = specs + 1
		local proto, list = spec:match("^(%a+):(.+)$")
		if not proto or (proto ~= "tcp" and proto ~= "udp") then
			return false, "端口格式应为 udp:80,443 或 tcp:27015-27016"
		end
		if list:sub(1, 1) == "," or list:sub(-1) == "," or list:find(",,", 1, true) then
			return false, "端口列表有多余逗号"
		end
		local n = 0
		for item in list:gmatch("[^,]+") do
			n = n + 1
			local a, b = item:match("^(%d+)%-(%d+)$")
			if a then
				a, b = tonumber(a), tonumber(b)
				if not a or not b or a > b or b > 65535 then
					return false, "端口范围无效: " .. item
				end
			else
				local p = tonumber(item:match("^(%d+)$"))
				if not p or p > 65535 then
					return false, "端口无效: " .. item
				end
			end
		end
		if n == 0 then return false, "端口列表为空" end
		if n > 15 then return false, "单个协议最多 15 个端口/范围项" end
	end
	if specs == 0 then return false, "至少填写一个端口段" end
	return true
end

local function clean_ips(s)
	local out = {}
	for tok in tostring(s or ""):gmatch("[^%s,]+") do
		local a, b, c, d = tok:match("^(%d+)%.(%d+)%.(%d+)%.(%d+)$")
		if not a then return nil, "无效 IP: " .. tok end
		for _, v in ipairs({ a, b, c, d }) do
			if tonumber(v) > 255 then return nil, "无效 IP: " .. tok end
		end
		out[#out + 1] = tok
		if #out > 50 then return nil, "优先级 IP 数量不能超过 50 个" end
	end
	return table.concat(out, " "), nil
end

-- ===== overview =====

local function recommendations(wan, wifi, split, qos)
	local rec = {}
	for _, i in ipairs(wan.ifaces or {}) do
		if i.state ~= "up" and i.name ~= "Wan5G" then
			rec[#rec + 1] = i.name .. " 当前不可用（" .. (i.mwan3 ~= "" and i.mwan3 or i.state) .. "），负载均衡权重已为 0。"
		elseif i.name == "Wan5G" and i.state ~= "up" then
			rec[#rec + 1] = "Wan5G 离线（SIM/5G 链路未就绪，可忽略）。"
		end
		if i.state == "up" and (i.loss or 0) >= 50 then
			rec[#rec + 1] = i.name .. " 丢包率 " .. tostring(i.loss) .. "%，建议检查线路。"
		end
	end
	if wan.policy ~= "" and wan.policy ~= "balanced" then
		rec[#rec + 1] = "当前负载均衡策略为 " .. wan.policy .. "（非 balanced）；一键优化不会刷新权重，避免干扰手动选路。"
	end
	if wifi.scan and wifi.scan.scan_ok == false then
		rec[#rec + 1] = "WiFi 扫描没有有效数据，本次不会切换信道/频宽；请检查无线状态后重试。"
	elseif wifi.scan and wifi.scan.radios then
		for _, r in ipairs(wifi.scan.radios) do
			if r.current and r.recommended and tostring(r.current) ~= tostring(r.recommended) then
				rec[#rec + 1] = "WiFi " .. r.radio .. " 当前信道 " .. tostring(r.current) ..
					"，建议 " .. tostring(r.recommended) .. "（在 WiFi 信道页签确认应用）。"
			end
		end
	else
		rec[#rec + 1] = "WiFi 信道暂无扫描结果，点击“一键诊断”可扫描并给出建议。"
	end
	local wide = {}
	for _, r in ipairs(wifi.current or {}) do
		if r.htmode == "HT160" then wide[#wide + 1] = r.radio end
	end
	if #wide > 0 then
		rec[#rec + 1] = "5GHz 频宽为 HT160（" .. table.concat(wide, ", ") .. "），更易受干扰；可在智能优化里勾选 WiFi 优化，同步降到 HT80（峰值速率会下降）。"
	end
	if not qos.enabled then
		rec[#rec + 1] = "QoS 未启用。可在 QoS 页签启用优先级（默认不加带宽限制）；要控制上传缓冲，请填写真实上传 Mbps 并开启整形。"
	elseif qos.shaping and qos.accel.ecm then
		rec[#rec + 1] = "QoS 已启用整形，但硬件加速（ECM/PPE）仍在运行：整形只覆盖未加速流量，DSCP 优先级会尝试透传到硬件；若要全量整形需在 QoS 页签关闭硬件加速。"
	elseif qos.enabled and not qos.shaping then
		rec[#rec + 1] = "QoS 已启用但未开启上传整形：只有优先级/公平队列，不限制上传带宽。"
	end
	if not split.ok then
		rec[#rec + 1] = "智能分流面板服务（3037 端口）不可用，请检查 /etc/init.d/smart-proxy。"
	elseif split.audit_available and not split.audit_ok then
		rec[#rec + 1] = "智能分流引擎审计未通过" .. (split.summary ~= "" and ("：" .. split.summary) or "") .. "。"
	elseif split.audit_available and #(split.conflicts or {}) > 0 then
		rec[#rec + 1] = "智能分流检测到配置冲突，请查看智能分流页签。"
	end
	if qos.enabled and split.ok and split.openbox_running then
		rec[#rec + 1] = "智能分流/OpenBox 正在运行：QoS 端口分类只对直接转发的流量有效，经代理隧道的流量可能按出口连接分类。"
	end
	return rec
end

local function overview_payload()
	local wan   = wan_info()
	local wifi  = wifi_info()
	local split = split_info()
	local qos   = qos_status_payload()
	return {
		ok = true,
		ts = os.date("%Y-%m-%d %H:%M:%S"),
		wan = wan,
		wifi = wifi,
		split = split,
		qos = qos,
		recommendations = recommendations(wan, wifi, split, qos),
	}
end

-- ===== actions =====

-- ===== 一键优化：后台任务 =====
-- WiFi 重载会短暂断开客户端连接，长耗时步骤也可能被代理超时切断；
-- 因此优化改为后台 worker 执行，前端提交任务并轮询状态，断线/刷新后可继续取回结果。
local OPT_STATUS = "/tmp/netcenter-optimize-status.json"
local OPT_PARAMS = "/tmp/netcenter-optimize-params.json"
local OPT_WORKER = "/usr/bin/netcenter-optimize-worker.lua"

local function opt_now()
	return os.date("%Y-%m-%d %H:%M:%S")
end

local function opt_self_pid()
	local ok, stat = pcall(fs.readfile, "/proc/self/stat")
	if ok and stat then return tonumber(stat:match("^(%d+)")) or 0 end
	return 0
end

local function opt_proc_cmd(pid)
	pid = tonumber(pid)
	if not pid or pid <= 0 then return "" end
	local ok, data = pcall(fs.readfile, "/proc/" .. tostring(pid) .. "/cmdline")
	if ok and type(data) == "string" then return data end
	return ""
end

local function opt_job_alive(st)
	if type(st) ~= "table" or st.state ~= "running" then return false end
	return opt_proc_cmd(st.pid):match("netcenter%-optimize%-worker") ~= nil
end

local function opt_job_starting(st)
	if type(st) ~= "table" or st.state ~= "running" then return false end
	local pid = tonumber(st.pid) or 0
	if pid > 0 then return false end
	return os.time() - (tonumber(st.started_epoch) or 0) <= 20
end

local function write_status(st)
	local tmp = OPT_STATUS .. ".tmp"
	local f = io.open(tmp, "w")
	if not f then return false end
	f:write(jsonc.stringify(st))
	f:close()
	os.rename(tmp, OPT_STATUS)
	return true
end

local function run_optimize(opts, on_progress)
	opts = opts or {}
	local do_qos = opts.qos and true or false
	local do_bal = opts.bal and true or false
	local do_split = opts.split and true or false
	local do_wifi = opts.wifi and true or false
	local do_accel = opts.accel and true or false
	local do_wifi_width = opts.wifi_width and true or false
	local steps = {}
	local function step(ok, msg, output)
		steps[#steps + 1] = { ok = ok and true or false, msg = msg, output = trim(output or "") }
		if on_progress then pcall(on_progress, steps) end
	end
		local uci = require("luci.model.uci").cursor()
		local q0 = qos_status_payload()

		if do_qos then
			local ecm_before = q0.accel.ecm
			if q0.shaping and ecm_before and do_accel then
				uci:set("qospriority", "main", "accel_off", "1")
				uci:commit("qospriority")
				local rc_acc = luci.sys.call("timeout 30 /etc/init.d/qca-nss-ecm stop >/tmp/netcenter-accel.out 2>&1")
				local out_acc = ""
				local f = io.open("/tmp/netcenter-accel.out", "r")
				if f then out_acc = f:read("*a") or ""; f:close() end
				step(rc_acc == 0, rc_acc == 0 and "QoS 整形需要：已关闭硬件加速（ECM/PPE）" or "关闭硬件加速失败", out_acc)
			elseif q0.shaping and ecm_before and not do_accel then
				step(true, "提示：硬件加速仍在运行，QoS 整形只覆盖未加速流量；可勾选自动关闭硬件加速。", "")
			end

			uci:set("qospriority", "main", "enabled", "1")
			uci:commit("qospriority")
			luci.sys.call("/etc/init.d/qos-priority enable >/dev/null 2>&1")
			local rc = luci.sys.call("timeout 30 /usr/bin/qos-priority.sh apply >/tmp/netcenter-qos.out 2>&1")
			local out = ""
			local f = io.open("/tmp/netcenter-qos.out", "r")
			if f then out = f:read("*a") or ""; f:close() end
			local q = qos_status_payload()
			local online, cake = 0, 0
			for _, w in ipairs(q.wans or {}) do
				if w.up then
					online = online + 1
					if tostring(w.qdisc or ""):match("^qdisc%s+cake") then cake = cake + 1 end
				end
			end
			local qok = (rc == 0 and q.enabled and (q.dscp_rules or 0) > 0 and online > 0 and cake == online)
			step(qok,
				qok and ("QoS 已应用并验证：DSCP 规则 " .. tostring(q.dscp_rules) .. " 条，在线 WAN 中 " .. cake .. "/" .. online .. " 使用 CAKE")
					or ("QoS 应用未完全生效：rc=" .. tostring(rc) .. "，DSCP 规则=" .. tostring(q.dscp_rules) .. "，CAKE=" .. cake .. "/" .. online),
				out)
			if q.shaping and q.accel.ecm then
				step(true, "提示：硬件加速仍在运行，CAKE 整形只覆盖未加速流量。", "")
			end
		end

		if do_bal then
			local policy = uci:get("mwan3", "default_rule", "use_policy") or ""
			if policy ~= "balanced" then
				step(true, "当前负载均衡策略为 " .. policy .. "，非 balanced；已跳过权重刷新（避免干扰手动选路）。", "")
			else
				local rc = luci.sys.call("timeout 60 /usr/bin/wan-scheduler.sh >/tmp/netcenter-wan.out 2>&1")
				local out = ""
				local f = io.open("/tmp/netcenter-wan.out", "r")
				if f then out = f:read("*a") or ""; f:close() end
				local sched = read_json("/var/run/wan-scheduler.json")
				local updated = sched and sched.updated or ""
				local ok = (rc == 0 and updated ~= "")
				step(ok, ok and ("负载均衡：已按延迟刷新权重（" .. updated .. "）") or "负载均衡探测/刷新失败", out)
			end
		end

		if do_split then
			local s = split_info()
			step(s.ok, s.ok and "智能分流服务正常" or "智能分流服务不可用", s.summary or "")
			if s.ok and s.openbox_running then
				step(true, "提示：OpenBox/智能分流正在运行；QoS 端口分类只对直接转发流量有效，代理封装流量可能按出口连接分类。", "")
			end
		end

		if do_wifi then
			local cmd = "/usr/bin/wifi-channel-repair.sh"
			if do_wifi_width then cmd = cmd .. " --ht80" end
			local rc = luci.sys.call("timeout 90 " .. cmd .. " >/tmp/netcenter-wifi-apply.out 2>&1")
			local out = ""
			local f = io.open("/tmp/netcenter-wifi-apply.out", "r")
			if f then out = f:read("*a") or ""; f:close() end
			local scan = read_json("/var/run/wifi-channel.json")
			if not scan or scan.scan_ok == 0 or scan.scan_ok == false then
				step(false, "WiFi 扫描无有效数据，本次未切换信道/频宽。", out)
			else
				local changed = (scan.changed == 1 or scan.changed == true)
				local ok = (rc == 0)
				local msg = "WiFi 优化完成：" .. (changed and "已应用信道/频宽" or "信道/频宽已是较优")
				if do_wifi_width then msg = msg .. "；5GHz 请求 HT80" end
				step(ok, ok and msg or "WiFi 优化失败", out)
				local applied = true
				for _, r in ipairs(scan.radios or {}) do
					if tostring(uci:get("wireless", r.radio, "channel")) ~= tostring(r.recommended) then
						applied = false
					end
				end
				if do_wifi_width and uci:get("wireless", "wifi1", "htmode") ~= "HT80" then applied = false end
				if do_wifi_width and uci:get("wireless", "wifi2", "htmode") ~= "HT80" then applied = false end
				if ok and applied then
					step(true, "WiFi 配置校验通过（信道/频宽与扫描建议一致）。", "")
				elseif ok then
					step(false, "WiFi 配置校验未通过：信道或频宽可能未生效。", "")
				end
			end
		end
	return { ok = true, ts = opt_now(), steps = steps, overview = overview_payload() }
end

-- 后台 worker 入口：lua /usr/bin/netcenter-optimize-worker.lua <job-id>
function optimize_worker(job)
	local opts = read_json(OPT_PARAMS) or {}
	local st = {
		job = job,
		state = "running",
		pid = opt_self_pid(),
		started = opt_now(),
		started_epoch = os.time(),
		updated = opt_now(),
		steps = {},
	}
	local function save()
		st.updated = opt_now()
		for _, s in ipairs(st.steps or {}) do
			if type(s.output) == "string" and #s.output > 4000 then
				s.output = s.output:sub(1, 3990) .. "\n…(输出过长已截断)"
			end
		end
		write_status(st)
	end
	save()
	local ok, res = pcall(run_optimize, opts, function(steps)
		st.steps = steps
		save()
	end)
	if not ok then
		st.state = "error"
		st.ok = false
		st.error = tostring(res)
		save()
		return
	end
	st.steps = res.steps or {}
	st.ts = res.ts
	st.overview = res.overview
	st.ok = true
	st.state = "done"
	save()
end

function action_netcenter()
	local act = luci.http.formvalue("action") or ""

	if act == "overview" then
		jout(overview_payload())
		return
	end

	if act == "diagnose" then
		luci.sys.call("timeout 60 /usr/bin/wifi-channel-repair.sh --dry-run >/tmp/netcenter-wifi.out 2>&1")
		jout(overview_payload())
		return
	end

	if act == "optimize" then
		-- 兼容旧前端：同步执行；新前端使用 optimize_start + optimize_status
		jout(run_optimize({
			qos = (luci.http.formvalue("qos") ~= "0"),
			bal = (luci.http.formvalue("balance") ~= "0"),
			split = (luci.http.formvalue("split") ~= "0"),
			wifi = (luci.http.formvalue("wifi") == "1"),
			accel = (luci.http.formvalue("accel") == "1"),
			wifi_width = (luci.http.formvalue("wifi_width") == "1"),
		}))
		return
	end

	if act == "optimize_start" then
		local old = read_json(OPT_STATUS)
		if opt_job_alive(old) or opt_job_starting(old) then
			jout({ ok = false, running = true, job = old.job, error = "已有一键优化正在执行，请等待完成" })
			return
		end
		local job = tostring(os.time()) .. "-" .. tostring(opt_self_pid()) .. "-" .. tostring(math.random(1000, 9999))
		local opts = {
			qos = (luci.http.formvalue("qos") ~= "0"),
			bal = (luci.http.formvalue("balance") ~= "0"),
			split = (luci.http.formvalue("split") ~= "0"),
			wifi = (luci.http.formvalue("wifi") == "1"),
			accel = (luci.http.formvalue("accel") == "1"),
			wifi_width = (luci.http.formvalue("wifi_width") == "1"),
		}
		local pf = io.open(OPT_PARAMS, "w")
		if not pf then
			jout({ ok = false, error = "无法写入优化任务参数文件" })
			return
		end
		pf:write(jsonc.stringify(opts))
		pf:close()
		write_status({
			job = job,
			state = "running",
			pid = 0,
			started = opt_now(),
			started_epoch = os.time(),
			updated = opt_now(),
			steps = {},
		})
		luci.sys.call("nohup lua " .. OPT_WORKER .. " " .. job ..
			" </dev/null >/tmp/netcenter-optimize-worker.log 2>&1 &")
		jout({ ok = true, job = job })
		return
	end

	if act == "optimize_status" then
		local st = read_json(OPT_STATUS)
		if not st then
			jout({ ok = false, state = "none", error = "暂无优化任务" })
			return
		end
		local want = luci.http.formvalue("job") or ""
		if want ~= "" and tostring(st.job or "") ~= want then
			jout({ ok = false, state = "none", error = "优化任务已更换，请刷新页面", job = st.job })
			return
		end
		if st.state == "running" then
			local pid = tonumber(st.pid) or 0
			if pid > 0 then
				if not opt_job_alive(st) then
					st.state = "error"
					st.error = "优化进程已退出（可能被系统终止）"
					st.ts = opt_now()
					write_status(st)
				end
			elseif os.time() - (tonumber(st.started_epoch) or os.time()) > 20 then
				st.state = "error"
				st.error = "优化进程未能启动，请查看 /tmp/netcenter-optimize-worker.log"
				st.ts = opt_now()
				write_status(st)
			end
		end
		jout(st)
		return
	end

	-- ===== QoS actions =====
	if act == "qos_status" then
		jout(qos_status_payload())
		return
	end

	if act == "qos_apply" then
		local enabled = (luci.http.formvalue("enabled") == "1") and "1" or "0"
		local shaping = (luci.http.formvalue("shaping") == "1") and "1" or "0"
		local overhead = tonumber(luci.http.formvalue("overhead") or "22")
		if not overhead or overhead < 0 or overhead > 255 or overhead ~= math.floor(overhead) then
			jout({ ok = false, error = "overhead 必须是 0-255 的整数" })
			return
		end
		local high_clients, e1 = clean_ips(luci.http.formvalue("high_clients") or "")
		if not high_clients then jout({ ok = false, error = e1 }); return end
		local low_clients, e2 = clean_ips(luci.http.formvalue("low_clients") or "")
		if not low_clients then jout({ ok = false, error = e2 }); return end

		local uploads = {}
		for _, w in ipairs(WANS) do
			local v = tonumber(luci.http.formvalue("wan_" .. w) or "")
			if not v or v < 0 or v > 10000 or v ~= math.floor(v) then
				jout({ ok = false, error = w .. " 上传带宽必须是 0-10000 的整数 (Mbps)" })
				return
			end
			if shaping == "1" and v == 0 then
				jout({ ok = false, error = w .. " 开启整形时上传带宽必须大于 0" })
				return
			end
			uploads[w] = tostring(v)
		end

		local class_enabled, class_ports = {}, {}
		for _, c in ipairs(CLASSES) do
			class_enabled[c] = (luci.http.formvalue("class_" .. c .. "_enabled") == "1") and "1" or "0"
			local ports = luci.http.formvalue("class_" .. c .. "_ports") or ""
			local ok, err = valid_ports(ports)
			if not ok then
				jout({ ok = false, error = c .. " 端口配置错误: " .. err })
				return
			end
			class_ports[c] = trim(ports)
		end

		local uci = require("luci.model.uci").cursor()
		uci:set("qospriority", "main", "enabled", enabled)
		uci:set("qospriority", "main", "shaping", shaping)
		uci:set("qospriority", "main", "overhead", tostring(overhead))
		uci:set("qospriority", "main", "high_clients", high_clients)
		uci:set("qospriority", "main", "low_clients", low_clients)
		for _, w in ipairs(WANS) do
			uci:set("qospriority", w, "upload_mbps", uploads[w])
		end
		for _, c in ipairs(CLASSES) do
			uci:set("qospriority", c, "enabled", class_enabled[c])
			uci:set("qospriority", c, "ports", class_ports[c])
		end
		uci:commit("qospriority")

		luci.sys.call("/etc/init.d/qos-priority enable >/dev/null 2>&1")
		local outfile = "/tmp/netcenter-qos-apply.out"
		local rc
		if enabled == "1" then
			rc = luci.sys.call("/usr/bin/qos-priority.sh apply >" .. outfile .. " 2>&1")
		else
			rc = luci.sys.call("/usr/bin/qos-priority.sh stop >" .. outfile .. " 2>&1")
		end
		local out = ""
		local f = io.open(outfile, "r")
		if f then out = f:read("*a") or ""; f:close() end
		jout({ ok = rc == 0, rc = rc, output = trim(out) })
		return
	end

	if act == "qos_stop" then
		local uci = require("luci.model.uci").cursor()
		uci:set("qospriority", "main", "enabled", "0")
		uci:commit("qospriority")
		local rc = luci.sys.call("/usr/bin/qos-priority.sh stop >/tmp/netcenter-qos-apply.out 2>&1")
		local out = ""
		local f = io.open("/tmp/netcenter-qos-apply.out", "r")
		if f then out = f:read("*a") or ""; f:close() end
		jout({ ok = rc == 0, rc = rc, output = trim(out) })
		return
	end

	if act == "qos_accel" then
		local on = luci.http.formvalue("on") or "0"
		local uci = require("luci.model.uci").cursor()
		uci:set("qospriority", "main", "accel_off", on == "0" and "1" or "0")
		uci:commit("qospriority")
		local cmd
		if on == "0" then
			cmd = "/etc/init.d/qca-nss-ecm stop"
		elseif on == "1" then
			cmd = "/etc/init.d/qca-nss-ecm start"
		else
			jout({ ok = false, error = "无效参数" })
			return
		end
		local rc = luci.sys.call(cmd .. " >/tmp/netcenter-qos-accel.out 2>&1")
		local out = ""
		local f = io.open("/tmp/netcenter-qos-accel.out", "r")
		if f then out = f:read("*a") or ""; f:close() end
		jout({ ok = rc == 0, rc = rc, output = trim(out) })
		return
	end

	-- ===== WiFi channel actions (existing wifichannel functionality) =====
	if act == "wifi_diagnose" then
		luci.sys.call("timeout 60 /usr/bin/wifi-channel-repair.sh --dry-run >/tmp/netcenter-wifi.out 2>&1")
		redirect_tab("wifi")
		return
	end

	if act == "wifi_repair" then
		luci.sys.call("timeout 90 /usr/bin/wifi-channel-repair.sh >/tmp/netcenter-wifi-apply.out 2>&1")
		redirect_tab("wifi")
		return
	end

	if act == "wifi_setchannel" then
		local radio = (luci.http.formvalue("radio") or ""):gsub("[^%w]", "")
		local ch = tonumber(luci.http.formvalue("channel") or "")
		if radio ~= "" and ch then
			sh("uci set wireless." .. radio .. ".channel=" .. ch)
			sh("uci commit wireless")
			sh("wifi reload")
		end
		redirect_tab("wifi")
		return
	end

	if act == "wifi_restartwifi" then
		sh("wifi reload")
		redirect_tab("wifi")
		return
	end

	if act == "wifi_autorepair" then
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
		redirect_tab("wifi")
		return
	end

	-- ===== load-balancing actions (existing mwan3panel functionality) =====
	if act == "mwan_probe" then
		luci.sys.call("timeout 60 /usr/bin/mwan3-latency.sh >/tmp/netcenter-mwan.out 2>&1")
		redirect_tab("mwan")
		return
	end

	if act == "mwan_setpolicy" then
		local p = luci.http.formvalue("policy") or "balanced"
		if p == "Wan10010_only" or p == "Wan10086_only" or p == "balanced" then
			sh("uci set mwan3.default_rule.use_policy=" .. p)
			sh("uci commit mwan3")
			sh("mwan3 restart")
		end
		redirect_tab("mwan")
		return
	end

	if act == "mwan_setweight" then
		local i = (luci.http.formvalue("iface") or ""):gsub("[^%w]", "")
		local w = tonumber(luci.http.formvalue("weight") or "")
		if i ~= "" and w and w >= 1 and w <= 10 then
			sh("uci set mwan3." .. i .. "_m1.weight=" .. w)
			sh("uci commit mwan3")
			sh("mwan3 restart")
		end
		redirect_tab("mwan")
		return
	end

	if act == "mwan_restart" then
		sh("/etc/init.d/mwan3 restart")
		redirect_tab("mwan")
		return
	end

	if act == "mwan_autolatency" then
		local on = luci.http.formvalue("on") or "0"
		local f = io.open("/etc/crontabs/root", "r")
		local lines = {}
		if f then
			for ln in f:lines() do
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
		redirect_tab("mwan")
		return
	end

	jout({ ok = false, error = "未知操作" })
end
