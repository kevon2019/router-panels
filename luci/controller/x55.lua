module("luci.controller.x55", package.seeall)

local sys = require "luci.sys"
local http = require "luci.http"

-- 5G 上网卡：Qualcomm X55 / TSM1101 模组 + Wan5G 接口，统一在同一页
function index()
	local fs = require "nixio.fs"
	if not fs.access("/usr/bin/x55-ctl.sh") then return end
	entry({"admin", "network", "x55"}, template("x55"), _("5G 上网卡"), 62)
	entry({"admin", "network", "x55", "status"}, call("act_status")).leaf = true
	entry({"admin", "network", "x55", "at"}, call("act_at")).leaf = true
	entry({"admin", "network", "x55", "cfun"}, call("act_cfun")).leaf = true
	entry({"admin", "network", "x55", "reset"}, call("act_reset")).leaf = true
	entry({"admin", "network", "x55", "dial"}, call("act_dial")).leaf = true
	entry({"admin", "network", "x55", "hangup"}, call("act_hangup")).leaf = true
	entry({"admin", "network", "x55", "caps"}, call("act_caps")).leaf = true
	entry({"admin", "network", "x55", "sms_list"}, call("act_sms_list")).leaf = true
	entry({"admin", "network", "x55", "sms_send"}, call("act_sms_send")).leaf = true
	entry({"admin", "network", "x55", "save"}, call("act_save")).leaf = true
	entry({"admin", "network", "x55", "log"}, call("act_log")).leaf = true
	entry({"admin", "network", "x55", "wan"}, call("act_wan")).leaf = true
	entry({"admin", "network", "x55", "wanstatus"}, call("act_wanstatus")).leaf = true
end

local function json_out(s)
	http.prepare_content("application/json")
	http.write(s or "{}")
end

local function text_out(s)
	http.prepare_content("text/plain")
	http.write(s or "")
end

local function sh(cmd)
	local f = io.popen(cmd .. " 2>&1")
	local out = f and f:read("*a") or ""
	if f then f:close() end
	return out
end

local function json_escape(s)
	s = s or ""
	s = s:gsub("\\", "\\\\"):gsub('"', '\\"'):gsub("\r", ""):gsub("\n", "\\n"):gsub("\t", " ")
	return s
end

local CTL = "/usr/bin/x55-ctl.sh"
local WRAP = "/usr/bin/x55-luci.sh"

-- 模组状态有缓存：AT 口忙时页面不陪等（5 秒内复用上次结果）
local CACHE = "/var/run/x55.status.cache"
local function cached_status(maxage, fresh)
	local nfs = require "nixio.fs"
	if not fresh then
		local st = nfs.stat(CACHE)
		if st and st.mtime and (os.time() - st.mtime) <= maxage then
			local fh = io.open(CACHE, "r")
			if fh then local d = fh:read("*a"); fh:close(); if d and #d > 2 then return d end end
		end
	end
	local d = sh(WRAP .. " 20 " .. CTL .. " status")
	if d and d:find('"present"') then
		local fh = io.open(CACHE, "w")
		if fh then fh:write(d); fh:close() end
	end
	return d
end

function act_status()
	json_out(cached_status(60, http.formvalue("fresh") == "1"))
end

function act_log()
	json_out(sh(WRAP .. " 8 " .. CTL .. " log"))
end

-- Wan5G 接口状态（合并页“无线上网”卡片；任何一步都不会把页面卡住）
function act_wanstatus()
	local st = cached_status(60, false)
	local mod = st:find('"present":true') ~= nil
	local sim = st:match('"sim":"([^"]*)"') or ""
	local reg = st:match('"reg_state":"([^"]*)"') or ""
	local op = st:match('"operator":"([^"]*)"') or ""
	local ifs = sh("ifstatus Wan5G")
	local up = ifs:find('"up":%s*true') ~= nil
	local dev = ifs:match('"device":%s*"([^"]*)"') or "ppp0"
	local ip = ""
	local addr = sh("ip -4 -o addr show " .. dev .. " 2>/dev/null")
	local m = addr:match("inet%s+([%d%.]+)")
	if m then ip = m end
	json_out(string.format('{"module":%s,"sim":"%s","reg":"%s","operator":"%s","wan_up":%s,"device":"%s","ip":"%s"}',
		mod and "true" or "false", json_escape(sim), json_escape(reg), json_escape(op),
		up and "true" or "false", json_escape(dev), json_escape(ip)))
end

-- 拨号 / 断开 / 重拨：先动模组侧，再用 netifd 兜底
function act_wan()
	local a = http.formvalue("action") or ""
	local out = ""
	if a == "up" then
		out = sh(WRAP .. " 25 " .. CTL .. " dial")
		out = out .. sh("ifup Wan5G 2>&1")
	elseif a == "down" then
		out = sh("ifdown Wan5G 2>&1")
		out = out .. sh(WRAP .. " 20 " .. CTL .. " hangup")
	elseif a == "redial" then
		sh("ifdown Wan5G 2>&1")
		sh(WRAP .. " 20 " .. CTL .. " hangup")
		out = sh(WRAP .. " 25 " .. CTL .. " dial")
		out = out .. sh("ifup Wan5G 2>&1")
	end
	text_out(out)
end

function act_at()
	local c = http.formvalue("cmd") or ""
	c = c:gsub("[\r\n;`$<>|&\\]", "")
	if c == "" then json_out('{"error":"空命令"}') return end
	json_out(sh(WRAP .. " 12 " .. CTL .. " at '" .. c .. "'"))
end

function act_cfun()
	local v = http.formvalue("on") == "1" and "1" or "0"
	json_out(sh(WRAP .. " 12 " .. CTL .. " cfun " .. v))
end

function act_reset()
	json_out(sh(WRAP .. " 15 " .. CTL .. " reset"))
end

function act_dial()
	json_out(sh(WRAP .. " 25 " .. CTL .. " dial"))
end

function act_hangup()
	json_out(sh(WRAP .. " 20 " .. CTL .. " hangup"))
end

function act_caps()
	json_out(sh(WRAP .. " 20 " .. CTL .. " caps"))
end

function act_sms_list()
	json_out(sh(WRAP .. " 20 " .. CTL .. " sms_list"))
end

function act_sms_send()
	local n = http.formvalue("number") or ""
	local t = http.formvalue("text") or ""
	n = n:gsub("[^%d%+]", "")
	t = t:gsub("[\r\n'`$;|&\\]", " ")
	json_out(sh(WRAP .. " 20 " .. CTL .. " sms_send '" .. n .. "' '" .. t .. "'"))
end

function act_save()
	local apn = http.formvalue("apn") or ""
	local en  = http.formvalue("enabled") == "1" and "1" or "0"
	local w   = http.formvalue("weight") or "1"
	apn = apn:gsub("[^%w%._%-]", "")
	w = w:gsub("%D", "")
	if w == "" then w = "1" end
	text_out(sh(WRAP .. " 25 " .. CTL .. " save '" .. apn .. "' " .. en .. " " .. w))
end
