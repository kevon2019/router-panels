module("luci.controller.privacy", package.seeall)

local fs = require "nixio.fs"

function index()
	if not fs.access("/www/privacy/index.html") then
		return
	end
	entry({"admin", "services", "privacy"}, template("privacy"), _("拦截控制面板"), 66)
end
