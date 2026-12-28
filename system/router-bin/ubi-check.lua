--[[
  ubi-check.lua — 校验 QWRT tplink_7tr13090 的裸 UBI 刷机包 (.bin)
  用法: lua ubi-check.lua <image.bin>
  输出人类可读结果；最后一行 RESULT: OK 或 RESULT: FAIL <原因>；失败退出码 1。

  本机原厂 UBI 布局（已实测）:
    - kernel / rootfs / rootfs_data 均为 dynamic 卷
    - kernel 34 LEB, rootfs 567 LEB, rootfs_data 最大 1287 LEB
    - 原厂工厂包里 rootfs_data 只声明 9 LEB 且无 PEB，首启由 fstools 扩容；
      本工具生成的自包含包把 rootfs_data 直接声明为 1287 LEB 并写入配置。
--]]
local path = arg[1]
if not path then
    print("RESULT: FAIL missing image path")
    os.exit(1)
end
local f = io.open(path, "rb")
if not f then
    print("RESULT: FAIL cannot open " .. tostring(path))
    os.exit(1)
end
local size = f:seek("end")
local PEB, VIDOFF, DATAOFF = 131072, 2048, 4096
local LEB = PEB - DATAOFF
local MAX_PEBS = 1932
local LAYOUT_ID = 0x7FFFEFFF

local function be32(s, o)
    local a, b, c, d = s:byte(o, o + 3)
    return a * 16777216 + b * 65536 + c * 256 + d
end
local function hex(s)
    return (s:gsub(".", function(c) return string.format("%02x", c:byte()) end))
end
local function fail(msg)
    print("RESULT: FAIL " .. msg)
    f:close()
    os.exit(1)
end

if size == 0 or (size % PEB) ~= 0 then
    fail(string.format("size %d is not a multiple of %d", size, PEB))
end
local pebs = math.floor(size / PEB)
if pebs > MAX_PEBS then
    fail(string.format("image has %d PEBs, exceeds rootfs partition (%d)", pebs, MAX_PEBS))
end
print(string.format("image: %s", path))
print(string.format("size:  %d bytes (%d PEBs x %d)", size, pebs, PEB))

local seq = nil
local vols, order = {}, {}
local layout_peb = nil
for i = 0, pebs - 1 do
    f:seek("set", i * PEB)
    local ec = f:read(64)
    if not ec or #ec < 64 or ec:sub(1, 4) ~= "UBI#" then
        fail(string.format("PEB %d: bad EC magic", i))
    end
    local s = be32(ec, 25)
    if seq == nil then seq = s end
    if s ~= seq then
        fail(string.format("PEB %d: image_seq 0x%08x != 0x%08x", i, s, seq))
    end

    f:seek("set", i * PEB + VIDOFF)
    local v = f:read(64)
    if not v or #v < 64 or v:sub(1, 4) ~= "UBI!" then
        fail(string.format("PEB %d: bad VID magic", i))
    end
    local vol_type = v:byte(6)
    local vol_id = be32(v, 9)
    local lnum = be32(v, 13)
    if vol_id == LAYOUT_ID then
        layout_peb = layout_peb or i
    else
        if not vols[vol_id] then
            vols[vol_id] = { type = vol_type, pebs = 0, maxlnum = -1, first = nil }
            order[#order + 1] = vol_id
        end
        local x = vols[vol_id]
        x.pebs = x.pebs + 1
        if lnum > x.maxlnum then x.maxlnum = lnum end
        if lnum == 0 then x.first = i end
    end
end
print(string.format("image_seq: 0x%08x", seq))
if not layout_peb then fail("layout volume not found") end

f:seek("set", layout_peb * PEB + DATAOFF)
local tbl = f:read(172 * 8)
local names, nvol = {}, 0
for n = 1, 8 do
    local rec = tbl:sub((n - 1) * 172 + 1, n * 172)
    if #rec == 172 then
        local rp = be32(rec, 1)
        local ty = rec:byte(13)
        local nl = rec:byte(15) * 256 + rec:byte(16)
        local name = rec:sub(17, 16 + nl)
        if rp > 0 or nl > 0 then
            names[n - 1] = { name = name, type = ty, reserved = rp }
            nvol = nvol + 1
            print(string.format("vtbl[%d]: %-12s type=%s reserved_pebs=%d", n - 1, name,
                ty == 2 and "static" or (ty == 1 and "dynamic" or tostring(ty)), rp))
        end
    end
end
if nvol ~= 3 then fail("volume table must contain exactly 3 volumes") end

local byname = {}
for _, r in pairs(names) do byname[r.name] = r end
local kernel, rootfs, data = byname["kernel"], byname["rootfs"], byname["rootfs_data"]
if not kernel or not rootfs or not data then fail("kernel/rootfs/rootfs_data volume missing") end
if kernel.type ~= 1 then fail("kernel volume is not dynamic") end
if rootfs.type ~= 1 then fail("rootfs volume is not dynamic") end
if data.type ~= 1 then fail("rootfs_data volume is not dynamic") end
if kernel.reserved ~= 34 then fail("kernel reserved_pebs != 34") end
if rootfs.reserved ~= 567 then fail("rootfs reserved_pebs != 567") end
if data.reserved ~= 1287 then fail("rootfs_data reserved_pebs != 1287") end

local function vol_by_name(n)
    for id, x in pairs(vols) do
        if x.first and names[id] and names[id].name == n then return id, x end
    end
    return nil
end
local kid, kx = vol_by_name("kernel")
local rid, rx = vol_by_name("rootfs")
local did, dx = vol_by_name("rootfs_data")
if not kid or not rid or not did then fail("volume ids for kernel/rootfs/rootfs_data missing") end
if kx.pebs ~= 34 then fail(string.format("kernel present PEBs %d != 34", kx.pebs)) end
if rx.pebs ~= 567 then fail(string.format("rootfs present PEBs %d != 567", rx.pebs)) end
if dx.pebs < 17 or dx.pebs > 1287 then fail(string.format("rootfs_data present PEBs %d out of range", dx.pebs)) end
local klen = (kx.maxlnum + 1) * LEB
local rlen = (rx.maxlnum + 1) * LEB
local dlen = (dx.maxlnum + 1) * LEB
print(string.format("data: kernel=%d rootfs=%d rootfs_data=%d bytes", klen, rlen, dlen))
if klen ~= 4317184 then fail("kernel data length != 4317184") end
if rlen ~= 71995392 then fail("rootfs data length != 71995392") end
if dlen <= 0 or dlen > 1287 * LEB then fail("rootfs_data data length invalid") end

local function first_data(peb)
    f:seek("set", peb * PEB + DATAOFF)
    return f:read(4)
end
local km, rm, dm = first_data(kx.first), first_data(rx.first), first_data(dx.first)
if not km or hex(km) ~= "d00dfeed" then fail("kernel does not start with FIT magic") end
if not rm or rm ~= "hsqs" then fail("rootfs does not start with squashfs magic") end
if not dm or hex(dm) ~= "31181006" then fail("rootfs_data does not start with UBIFS magic") end
print("magic: kernel=FIT, rootfs=squashfs, rootfs_data=UBIFS")
print("RESULT: OK")
f:close()
os.exit(0)
