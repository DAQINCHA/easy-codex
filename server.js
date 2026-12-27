import { createServer } from "node:http";
import { resolve } from "node:path";
import { createApplication } from "./lib/application.js";
import { createAdminLogin } from "./lib/security/password-store.js";
import { createTeamAccess } from "./lib/team/access.js";
import { createTemplateStore } from "./lib/threads/library.js";
import { entranceError, networkListeners } from "./lib/security/server-security.js";
import { checkAgentSetting, setting } from "./lib/config/environment.js";

checkAgentSetting();
const port = Number(setting("PORT") || process.env.PORT || setting("CODEX_PORT") || 8899);
const teamPort = Number(setting("TEAM_PORT") || setting("CODEX_TEAM_PORT") || port + 1);
const root = resolve(setting("DATA_DIR") || resolve(import.meta.dirname, "data"));
const listeners = networkListeners(setting("LISTEN"), setting("HOST") || "127.0.0.1");
if (port === teamPort || [port, teamPort].some(n => !Number.isInteger(n) || n < 1 || n > 65535)) {
  throw new Error("管理员和团队端口必须有效且互不重复");
}

let app;
const admin = createAdminLogin(root);
const teamAccess = createTeamAccess({root, admin, teamPort, listeners, listen:() => listen(teamPort, true)});
const templates = createTemplateStore(root);
let servers = [];
let closing = false;

// 旧链接和重连请求仍需核对入口，不能把其他入口的请求转给 Codex。
async function listen(number, team = false) {
  const sockets = listeners.map(({address, sources}) => createServer((req, res) => {
    function reject(status, error) {
      res.writeHead(status, {"content-type":"application/json; charset=utf-8", "cache-control":"no-store"});
      res.end(JSON.stringify({error}));
    }
    if (sources && !sources.check(req.socket.remoteAddress)) return reject(403, "Network not allowed");
    if (sources && address !== "127.0.0.1" &&
        req.headers.host !== address && req.headers.host !== address + ":" + req.socket.localPort) {
      return reject(403, "Unexpected host");
    }
    let url;
    try { url = new URL(req.url || "/", "http://localhost"); }
    catch { return reject(400, "Invalid request URL"); }
    const error = entranceError(url.searchParams, team);
    if (error) return reject(error, "无效的入口参数");
    if (team && !teamAccess.allows()) return reject(403, "未开放团队访问");
    req.team = team;
    req.agent = team ? teamAccess.cookieKey() : "admin";
    app.handleHttp(req, res, url).catch(() => {
      if (res.headersSent) res.destroy();
      else reject(500, "WebUI request failed");
    });
  }));
  const results = await Promise.allSettled(sockets.map((server, i) => new Promise((resolve, reject) => {
    const {address} = listeners[i];
    server.once("error", reject);
    server.listen(number, address, () => {
      server.off("error", reject);
      console.log(`Easy Codex${team ? " team" : ""} listening on http://${address}:${number}`);
      resolve();
    });
  })));
  const failed = results.find(row => row.status === "rejected");
  if (failed) {
    for (const server of sockets) if (server.listening) { server.close(); server.closeAllConnections(); }
    throw failed.reason;
  }
  return sockets;
}

async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  const timeout = setTimeout(() => process.exit(1), 6500);
  timeout.unref();
  for (const server of servers) { server.close(); server.closeAllConnections(); }
  teamAccess.close();
  await app?.close();
  process.exitCode = code;
}
try {
  app = createApplication({
    appRoot:import.meta.dirname, dataDir:resolve(root, "codex"), admin, templates, listeners, teamAccess,
  });
  servers = await listen(port);
  teamAccess.resume();
  process.once("SIGINT", () => shutdown());
  process.once("SIGTERM", () => shutdown());
} catch (error) {
  console.error("Easy Codex 启动失败", error.code || error.message);
  await shutdown(1);
}
