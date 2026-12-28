module("luci.controller.trae", package.seeall)

local fs = require "nixio.fs"

function index()
	if not fs.access("/mnt/data/ai-panel/server.js") then
		return
	end
	entry({"admin", "services", "trae"}, template("trae"), _("Trae AI工作台"), 66)
end
