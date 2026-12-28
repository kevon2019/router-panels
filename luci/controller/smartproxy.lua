module("luci.controller.smartproxy", package.seeall)

local fs = require "nixio.fs"

function index()
	-- Only show the Services entry when the panel is installed.
	if not fs.access("/mnt/data/smart-proxy/server.mjs") then
		return
	end
	entry({"admin", "services", "smartproxy"}, template("smartproxy"), _("智能分流控制面板"), 66)
end
