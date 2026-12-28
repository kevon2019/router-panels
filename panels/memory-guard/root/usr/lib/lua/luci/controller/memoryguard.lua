module("luci.controller.memoryguard", package.seeall)

local fs = require "nixio.fs"

function index()
	if not fs.access("/www/guard/index.html") then
		return
	end
	entry({"admin", "services", "memoryguard"}, template("memoryguard"), _("时序内存守护狗管理"), 67)
end
