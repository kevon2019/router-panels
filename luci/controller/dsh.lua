module("luci.controller.dsh", package.seeall)

local fs = require "nixio.fs"

function index()
	if not fs.access("/mnt/apps/dsh/run-web.sh") then
		return
	end
	entry({"admin", "services", "dsh"}, template("dsh"), _("DeepSeek Harness"), 65)
end
