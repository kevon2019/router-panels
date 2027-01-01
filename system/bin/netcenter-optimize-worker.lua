#!/usr/bin/lua
-- 一键优化后台 worker（由 netcenter 控制器启动，请勿手动运行）
-- 用法: lua /usr/bin/netcenter-optimize-worker.lua <job-id>
require "luci.sys"
require "luci.model.uci"
local mod = require "luci.controller.netcenter"
local job = arg and arg[1] or ""
if job == "" then os.exit(1) end
mod.optimize_worker(job)
