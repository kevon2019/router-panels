module("luci.controller.docker", package.seeall)
-- Portainer容器管理面板：Portainer 禁止被 iframe 嵌入（CSP frame-ancestors none），所以这里直接 302 过去
function index()
	entry({"admin", "services", "docker"}, call("go_portainer"), _("Portainer容器管理面板"), 61).dependent = false
end
function go_portainer()
	local host = luci.http.getenv("HTTP_HOST") or ""
	local proto = (luci.http.getenv("HTTP_X_FORWARDED_PROTO") or ""):lower()
	local https = (luci.http.getenv("HTTPS") or ""):lower()
	if host:match("example%.com$") or host:match("example%.com:")
		or https == "on" or proto == "https" then
		luci.http.redirect("https://docker.example.com/")
	else
		luci.http.redirect("http://192.168.1.254:9000/")
	end
end
