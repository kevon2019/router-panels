--[[
  ubi-extract.lua — 从裸 UBI 刷机包中提取三个卷的数据，供在线刷入使用
  用法: lua ubi-extract.lua <image.bin> <outdir>
  生成: kernel.bin, rootfs.bin, rootfs_data.ubifs
--]]
local path, outdir = arg[1], arg[2]
if not path or not outdir then
    io.stderr:write("usage: ubi-extract.lua <image.bin> <outdir>\n")
    os.exit(2)
end
local f = assert(io.open(path, "rb"))
local PEB, VIDOFF, DATAOFF = 131072, 2048, 4096
local LEB = PEB - DATAOFF
local LAYOUT_ID = 0x7FFFEFFF
local function be32(s, o)
    local a, b, c, d = s:byte(o, o + 3)
    return a * 16777216 + b * 65536 + c * 256 + d
end
local pebs = math.floor(f:seek("end") / PEB)
local vols = {}
local layout
for i = 0, pebs - 1 do
    f:seek("set", i * PEB + VIDOFF)
    local v = f:read(64)
    if v and v:sub(1, 4) == "UBI!" then
        local id = be32(v, 9)
        if id == LAYOUT_ID then
            layout = layout or i
        else
            local lnum = be32(v, 13)
            local dsz = be32(v, 21)
            local x = vols[id] or { pebs = {}, maxlnum = -1, last_dsz = 0 }
            vols[id] = x
            x.pebs[lnum] = i
            if lnum > x.maxlnum then x.maxlnum = lnum end
            if dsz > 0 then x.last_dsz = dsz end
        end
    end
end
if not layout then
    io.stderr:write("layout volume not found\n")
    os.exit(1)
end
f:seek("set", layout * PEB + DATAOFF)
local tbl = f:read(172 * 8)
local names = {}
for n = 1, 8 do
    local rec = tbl:sub((n - 1) * 172 + 1, n * 172)
    if #rec == 172 then
        local rp = be32(rec, 1)
        local nl = rec:byte(15) * 256 + rec:byte(16)
        if nl > 0 then names[rec:sub(17, 16 + nl)] = n - 1 end
    end
end
local mapping = { ["kernel"] = "kernel.bin", ["rootfs"] = "rootfs.bin", ["rootfs_data"] = "rootfs_data.ubifs" }
for name, out in pairs(mapping) do
    local id = names[name]
    if not id or not vols[id] then
        io.stderr:write("volume missing: " .. name .. "\n")
        os.exit(1)
    end
    local x = vols[id]
    local o = assert(io.open(outdir .. "/" .. out, "wb"))
    local total = 0
    for lnum = 0, x.maxlnum do
        local peb = x.pebs[lnum]
        if not peb then
            io.stderr:write(string.format("%s: lnum %d missing\n", name, lnum))
            os.exit(1)
        end
        f:seek("set", peb * PEB + DATAOFF)
        local d = f:read(LEB)
        local keep = #d
        if lnum == x.maxlnum and x.last_dsz > 0 and x.last_dsz < LEB then
            keep = x.last_dsz
        end
        o:write(d:sub(1, keep))
        total = total + keep
    end
    o:close()
    print(string.format("%s -> %s (%d bytes)", name, out, total))
end
f:close()
