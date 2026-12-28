module("luci.controller.tailscale", package.seeall)

local fs = require "nixio.fs"

function index()
	if not fs.access("/mnt/data/v6-access/panel/server.js") then
		return
	end
	entry({"admin", "services", "tailscale"}, template("tailscale"), _("Tailscale 管理面板"), 64)
end
