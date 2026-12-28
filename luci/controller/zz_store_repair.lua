module("luci.controller.zz_store_repair", package.seeall)

function index()
    local e = entry({"admin", "store", "repair"}, post("store_repair"))
    e.dependent = false
    e.leaf = true
end

function store_repair()
    local util = require "luci.util"
    local out = util.exec("/usr/bin/istore-store-repair.sh 2>&1") or ""
    local msg = out:gsub("[\r\n]+$", ""):gsub("\r", ""):gsub("\n", "；")
    if msg == "" then msg = "修复完成" end
    local code = 0
    if out:find("失败") or out:find("FAIL") then code = 1 end
    luci.http.prepare_content("application/json")
    luci.http.write_json({code = code, message = msg, stdout = out})
end
