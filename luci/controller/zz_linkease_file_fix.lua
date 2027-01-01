-- iStore health fix: LinkEase file manager compatibility with LinkEase Full.
--
-- LinkEase Full (linkeasefull) and the legacy LinkEase service (linkease) are
-- mutually exclusive. When LinkEase Full is enabled, the legacy service refuses
-- to start and /var/run/linkease.sock does not exist. The legacy file manager
-- route used to proxy to that socket and return HTTP 500 ("Internal Server
-- Error"). This overlay is processed after linkease_file.lua and therefore
-- replaces only the page route:
--
--   * legacy LinkEase running (socket exists): render the original file manager
--   * LinkEase Full enabled: redirect to its authenticated file manager portal
--   * neither service running: show a clear 503 page instead of a 500
--
-- The original controller and the legacy backend route are left untouched.

module("luci.controller.zz_linkease_file_fix", package.seeall)

local fs = require "nixio.fs"
local http = require "luci.http"
local dispatcher = require "luci.dispatcher"

local function linkeasefull_enabled()
	local uci = require "luci.model.uci".cursor()
	return uci:get_first("linkeasefull", "linkeasefull", "enabled") == "1"
end

-- RouterDog's old "data directory" dialog reads/writes the legacy
-- /api/local-device/data/ endpoint. LinkEase Full's legacy adapter rejects it
-- with 403 ("local auth not matched"). Map it onto the current LinkEase Full
-- data root and apply changes through LinkEase Full's own data-root API.
local local_data_home_to_path = {
	["/mnt/data"] = "/local/data",
	["/mnt/data/opt/docker"] = "/local/docker",
	["/mnt/ubi0_2"] = "/local/ubi0_2",
	["/"] = "/local/root",
}

local local_data_path_to_home = {
	["/local/data"] = "/mnt/data",
	["/local/docker"] = "/mnt/data/opt/docker",
	["/local/ubi0_2"] = "/mnt/ubi0_2",
	["/local/root"] = "/",
}

local function local_data_root()
	local uci = require "luci.model.uci".cursor()
	return uci:get_first("linkease", "linkease", "local_home") or ""
end

local function current_session_id()
	local util = require "luci.util"
	for _, key in ipairs({"sysauth_sso", "sysauth_https", "sysauth_http", "sysauth"}) do
		local sid = http.getcookie(key)
		if sid and sid ~= "" then
			local sdat = util.ubus("session", "get", { ubus_rpc_session = sid })
			if type(sdat) == "table" and type(sdat.values) == "table" then
				return sid
			end
		end
	end
	return nil
end

local function apply_local_data_root(target)
	local util = require "luci.util"
	local jsonc = require "luci.jsonc"
	local sid = current_session_id()
	if not sid then
		return nil, "local auth not matched"
	end

	local payload = jsonc.stringify({ storagePath = target })
	local command = table.concat({
		"/usr/bin/curl", "-sS", "-m", "30",
		"-H", util.shellquote("Content-Type: application/json"),
		"-H", util.shellquote("Cookie: linkease_openwrt_sid=" .. sid),
		"-X", "POST",
		"--data-binary", util.shellquote(payload),
		util.shellquote("http://127.0.0.1:19290/apps/api/v1/system/data-root/apply"),
	}, " ")
	local output = util.exec(command) or ""
	local response = jsonc.parse(output)
	if type(response) == "table" and response.code == 200 then
		return true
	end
	return nil, (type(response) == "table" and response.message) or "failed to apply data root"
end

local function handle_local_device_data()
	local method = http.getenv("REQUEST_METHOD") or ""
	if method == "GET" or method == "get" then
		local legacy = local_data_home_to_path[local_data_root()]
		http.prepare_content("application/json")
		if not legacy then
			http.write_json({ success = -1, error = "unsupported local data root" })
			return
		end
		http.write_json({ success = 0, result = { dataPath = legacy } })
		return
	end

	if method == "POST" or method == "post" then
		local jsonc = require "luci.jsonc"
		local request = jsonc.parse(http.content() or "") or {}
		local legacy = request.dataPath or ""
		local target = local_data_path_to_home[legacy]
		if not target then
			http.status(400, "Bad Request")
			http.prepare_content("application/json")
			http.write_json({ success = -1, error = "unsupported dataPath" })
			return
		end
		if target == "/" then
			http.status(400, "Bad Request")
			http.prepare_content("application/json")
			http.write_json({ success = -1, error = "data root cannot be /" })
			return
		end

		local ok, err = apply_local_data_root(target)
		if not ok then
			local forbidden = err == "local auth not matched"
			http.status(forbidden and 403 or 500, forbidden and "Forbidden" or "Internal Server Error")
			http.prepare_content("application/json")
			http.write_json({ success = -1, error = err })
			return
		end

		http.prepare_content("application/json")
		http.write_json({ success = 0, result = { dataPath = legacy } })
		return
	end

	http.status(405, "Method Not Allowed")
	http.prepare_content("application/json")
	http.write_json({ success = -1, error = "method not allowed" })
end

local function is_local_device_data_request()
	local uri = http.getenv("REQUEST_URI") or ""
	uri = uri:gsub("%?.*$", "")
	return uri == "/cgi-bin/luci/linkease/api/local-device/data/"
		or uri == "/cgi-bin/luci/linkease/api/local-device/data"
end

function index()
	local e = entry({"admin", "services", "linkease", "file"}, call("linkease_file_page"))
	e.leaf = true
	e.dependent = false

	-- The legacy file manager UI talks to this backend. Keep the original
	-- proxy when the legacy daemon is actually running, but never emit a raw
	-- 500 because /var/run/linkease.sock is missing.
	local backend = entry({"linkease"}, call("linkease_backend_compat"))
	backend.leaf = true
end

function linkease_file_page()
	if fs.access("/var/run/linkease.sock") then
		luci.template.render("linkease/file", {
			prefix = dispatcher.build_url("admin", "services", "linkease", "file")
		})
		return
	end

	if linkeasefull_enabled() then
		http.redirect(dispatcher.build_url("admin", "services", "linkeasefull", "open"))
		return
	end

	http.status(503, "Service Unavailable")
	http.prepare_content("text/html; charset=UTF-8")
	http.write([[<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>文件管理不可用</title></head>
<body><h2>文件管理服务未运行</h2><p>LinkEase 服务未启动。请启用 LinkEase 或 LinkEase Full 后重试。</p></body></html>]])
end

function linkease_backend_compat()
	if is_local_device_data_request() then
		handle_local_device_data()
		return
	end
	if fs.access("/var/run/linkease.sock") then
		local legacy = require "luci.controller.linkease_file"
		return legacy.linkease_backend()
	end

	http.status(503, "Service Unavailable")
	http.prepare_content("application/json")
	http.write_json({
		error = "LinkEase file manager is not running",
		hint = linkeasefull_enabled() and "Use LinkEase Full (/apps/)" or "Start LinkEase first"
	})
end
