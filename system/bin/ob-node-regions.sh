#!/bin/sh
# ob-node-regions.sh — 按地区分组节点，并在组内按真实延迟自动择优
#
# 分组（只做正常业务分类，不含任何敏感内容类别）：
#   视频类(YouTube/Netflix/TikTok) -> 美国 / 新加坡 / 台湾
#   AI 类                        -> 美国 / 越南（订阅没有菲律宾节点，有则自动加入）
#   其他境外(含 Google/GitHub/微软/游戏/默认) -> 香港 + 其它未被上面选中的地区
#   国内 / Apple                  -> 直连（保持原样）
#
# 用法: ob-node-regions.sh /opt/open-box/etc/config.json
# 幂等：每次内核启动前执行；节点/订阅变化后会自动重建三个 urltest 组。

CONF="$1"
[ -n "$CONF" ] && [ -s "$CONF" ] || exit 0
command -v jq >/dev/null 2>&1 || exit 0

TMP="$CONF.tmp.$$"

jq '
  def hasany($tag; $rs): any($rs[]; . as $r | $tag | contains($r));

  # 节点出站（带 server 的真实节点）
  (.outbounds | map(select(.server != null) | .tag)) as $nodes
  | ($nodes | map(select(hasany(.; ["美国", "新加坡", "台湾"])))) as $video
  | ($nodes | map(select(hasany(.; ["美国", "越南", "菲律宾"])))) as $ai
  | ($nodes | map(select(hasany(.; ["香港", "日本", "韩国", "英国", "德国", "法国", "加拿大", "澳大利亚", "俄罗斯", "土耳其", "印度", "马来西亚", "泰国", "印度尼西亚", "阿根廷"])))) as $default

  | [
      {type: "urltest", tag: "视频-自动", outbounds: $video,
       url: "http://www.gstatic.com/generate_204", interval: "120s", tolerance: 20,
       idle_timeout: "12h", interrupt_exist_connections: false},
      {type: "urltest", tag: "AI-自动", outbounds: $ai,
       url: "http://www.gstatic.com/generate_204", interval: "120s", tolerance: 20,
       idle_timeout: "12h", interrupt_exist_connections: false},
      {type: "urltest", tag: "默认-自动", outbounds: $default,
       url: "http://www.gstatic.com/generate_204", interval: "180s", tolerance: 60,
       idle_timeout: "12h", interrupt_exist_connections: false}
    ] as $groups

  # 用新算出的组替换旧组（幂等，同时适配订阅节点变化）
  | .outbounds = ((.outbounds | map(select(
        .tag != "视频-自动" and .tag != "AI-自动" and .tag != "默认-自动")))
      + $groups)

  # 把地区组挂到对应选择器，并设为默认；用户仍可随时手动切回“所有-自动/直连”等
  | def setgroup($selector; $group):
      if .tag == $selector then
        .default = $group
        | .outbounds = (if ((.outbounds // []) | index($group)) then .outbounds else ([$group] + (.outbounds // [])) end)
      else . end;
    .outbounds |= map(
      setgroup("Youtube"; "视频-自动")
      | setgroup("TikTok"; "视频-自动")
      | setgroup("Netflix"; "视频-自动")
      | setgroup("AI"; "AI-自动")
      | setgroup("Google"; "默认-自动")
      | setgroup("Github"; "默认-自动")
      | setgroup("Microsoft"; "默认-自动")
      | setgroup("Games"; "默认-自动")
      | setgroup("国外"; "默认-自动")
      | setgroup("Speed"; "默认-自动")
      | setgroup("其他"; "默认-自动")
    )

  # 未命中任何规则的流量：走默认地区组（国内仍由 geosite-cn/geoip-cn 规则直连）
  | .route.final = "其他"
' "$CONF" >"$TMP" 2>/dev/null

if [ -s "$TMP" ] && jq -e . "$TMP" >/dev/null 2>&1; then
	mv -f "$TMP" "$CONF"
else
	rm -f "$TMP"
fi
