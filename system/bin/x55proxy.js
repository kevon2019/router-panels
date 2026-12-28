// x55.example.com 的本地反代：http://<router>:9443 -> https://192.168.225.1（忽略自签证书）
// 这样 CF 隧道里只需一条 HTTP ingress，不用处理模组的自签证书。
const http = require("node:http");
const https = require("node:https");

const LISTEN = Number(process.env.X55_PROXY_PORT || 9443);
const UP_HOST = "192.168.225.1";
const UP_PORT = 443;
const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

function rewriteLocation(v) {
  if (typeof v !== "string") return v;
  return v.replace(/^https?:\/\/192\.168\.225\.1(:\d+)?/, "");
}

const server = http.createServer((req, res) => {
  const headers = Object.assign({}, req.headers);
  headers.host = UP_HOST;
  delete headers["accept-encoding"]; // 让上游返回明文，避免二次压缩问题
  const up = https.request({ host: UP_HOST, port: UP_PORT, path: req.url, method: req.method, headers, agent }, (r) => {
    const out = Object.assign({}, r.headers);
    if (out.location) out.location = rewriteLocation(out.location);
    res.writeHead(r.statusCode || 502, out);
    r.pipe(res);
  });
  up.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end("upstream error: " + e.message);
  });
  req.pipe(up);
});

server.listen(LISTEN, "0.0.0.0", () => console.log("x55 proxy listening on :" + LISTEN));
process.on("SIGTERM", () => { server.close(() => process.exit(0)); });
