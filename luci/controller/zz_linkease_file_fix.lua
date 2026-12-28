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
