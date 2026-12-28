module("luci.controller.docker", package.seeall)
-- Portainer容器管理面板：Portainer 禁止被 iframe 嵌入（CSP frame-ancestors none），所以这里直接 302 过去
function index()
	entry({"admin", "services", "docker"}, call("go_portainer"), _("Portainer容器管理面板"), 61).dependent = false
end
function go_portainer()
	luci.http.redirect("http://192.168.1.254:9000/")
end
