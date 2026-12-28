import { createCodexAgent } from "./connection/codex.js";
import { childEnvironment, reservedRoots, setting } from "./config.js";
import { gzipSync } from "node:zlib";
import { createTaskQueue } from "./threads/task-queue.js";
import { listSubtasks } from "./threads/subagents.js";
import { parseThreadSearch, searchThreads } from "./threads/search.js";
import { createLibrary } from "./threads/library.js";
import { checkPermissionAvailable, checkPermissionSelection, nativeTurnParams, permissionPolicy } from "./threads/permissions.js";
import { createTeamRuntime } from "./team/runtime.js";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve, extname, basename, sep } from "node:path";
import { hostname, tmpdir } from "node:os";
import { inside, privatePath, isDirectory, listFolders, readWorkspaceContext, resolveBrowsePath } from "./workspace/folder-service.js";
import { requestWaitingState } from "../public/shared/messages.js";
import { rpcErrorPayload } from "../public/shared/bridge-errors.js";
import { searchWorkspaceFiles } from "./workspace/file-search.js";
import { resolveLocalFile } from "./workspace/file-service.js";
import { sharePrefixes } from "../public/shared/shared-media.js";
import { MAX_UPLOAD_BYTES, UPLOAD_LIMIT_LABEL } from "../public/shared/upload-path.js";
import { mediaThumbnail, mediaVersion, resolveLocalImage, resolveLocalVideo, videoRange } from "./media.js";
import {
  createPasswordSession,
  createStoredPassword,
  checkBrowserRpc,
  isLocalAccountRequest,
  isAuthorizedHttpRequest,
  isRequestAuthorized,
  passwordSessionCookie,
  resolvePublicAsset,
  storedPasswordSessionSecret,
  unauthorizedResponse,
  verifyStoredPassword,
} from "./security/server-security.js";
import { loadStoredPassword, saveStoredPassword } from "./security/password-store.js";

const mime = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

// Only raw public files, shared by all entrances. Never retain generated HTML or API replies.
const publicFiles = new Map();

const eventData = data => `data: ${JSON.stringify(data)}\n\n`;

function publicAsset(path, root) {
  const entry = resolvePublicAsset(path, root);
  if (!entry) return null;
  const {file, metadata:{dev, ino, size, mtimeMs, ctimeMs}} = entry;
  const stamp = [dev, ino, size, mtimeMs, ctimeMs].join(":");
  const cached = publicFiles.get(file);
  if (cached?.stamp === stamp) return cached;
  const body = readFileSync(file);
  const version = createHash("sha256").update(body).digest("hex").slice(0, 20);
  const type = mime[extname(file)] || "application/octet-stream";
  const asset = {stamp, version, body, type, compressible:/^(?:text\/|image\/svg)/.test(type)};
  if (body.length <= 256 * 1024) {
    if (publicFiles.size >= 128) publicFiles.delete(publicFiles.keys().next().value);
    publicFiles.set(file, asset);
  }
  return asset;
}

export function createApplication({appRoot, publicDir = resolve(appRoot, "public"), dataDir, admin, templates, listeners, teamAccess}) {
  const uploadsDir = join(dataDir, "uploads");
  const setupHost = setting("SETUP_HOST");
  if (setupHost && !listeners.some(({address}) => address === setupHost)) {
    throw new Error("EASY_CODEX_SETUP_HOST must be a listening address");
  }
  const {environmentPassword, accessToken, managedPasswordPath} = admin;
  for (const path of [dataDir, managedPasswordPath]) {
    if (path === publicDir || path.startsWith(publicDir + sep)) {
      throw new Error("WebUI data and credentials must be stored outside public/");
    }
  }
  const localhostOnly = listeners.every(({address}) => ["127.0.0.1", "::1", "localhost"].includes(address));
  const homeDir = process.env.HOME || process.cwd();
  const projectless = setting("PROJECTLESS") === "true";
  const configuredReviewRoot = setting("REVIEW_ROOT") || null;
  if (projectless && !configuredReviewRoot) {
    throw new Error("EASY_CODEX_REVIEW_ROOT is required when EASY_CODEX_PROJECTLESS=true");
  }
  const defaultCwd = resolve(setting("CODEX_CWD") || setting("CWD") || (projectless ? homeDir : appRoot));
  const servicesDir = resolve(appRoot, "..");
  // Shares and services use the same parent. Keep the browser's existing roots.
  const machine = hostname().toLowerCase();
  const mediaShares = {
    hosts: new Set(["localhost", machine, machine + ".local", ...listeners.map(({address}) => address.toLowerCase())]),
    roots: new Map(basename(servicesDir) === "services"
      ? sharePrefixes.map(prefix => [prefix, resolve(servicesDir, "..", prefix)]).filter(([, root]) => isDirectory(root))
      : []),
  };
  const suggested = basename(servicesDir) === "services" ? [servicesDir] : [];
  const configuredRoots = setting("CODEX_WORKSPACE_ROOTS") ?? setting("WORKSPACE_ROOTS");
  const extraRoots = configuredRoots?.split(":").filter(Boolean) ?? suggested;
  const candidates = [resolve(homeDir), defaultCwd, ...extraRoots.map(path => resolve(appRoot, path))];
  const browseRoots = [...new Set(candidates.filter(isDirectory))].filter((path, _, roots) =>
    !roots.some(root => root !== path && inside(path, root)));

  function workspace(cwd) {
    const path = resolveBrowsePath(cwd || defaultCwd, browseRoots, homeDir);
    if (inside(path, dataDir)) throw new Error("不能使用应用数据目录作为工作区");
    if (!isDirectory(path)) throw new Error("工作目录不可用");
    return path;
  }

  function allowDownload(path, uploads = uploadsDir) {
    if (path === resolve(managedPasswordPath) || [...reservedRoots(), agent.generatedRoot()].some(root => inside(path, root)) ||
        (!path.startsWith(uploads + sep) && (privatePath(path) || inside(path, dataDir)))) {
      throw new Error("File unavailable");
    }
  }
  const imageRoots = [...new Set([...browseRoots, uploadsDir, resolve(tmpdir()), resolve("/tmp")])];
  const fileRoots = imageRoots.includes(defaultCwd) ? imageRoots : [...imageRoots, defaultCwd];
  const reviewRoots = [resolve(configuredReviewRoot || defaultCwd)];
  const sseClients = new Set();
  const approvals = new Map();
  // 先读取个人和团队索引。读取失败时既不启动 Codex，也不留下团队入口。
  const request = (method, params) => agent.request(method, params);
  const library = createLibrary({
    dataDir, request, workspace, broadcast, templates,
    getSharedTemplates:templates.list,
  });
  const teamRuntime = createTeamRuntime({
    dataDir, request, broadcast, settings:teamAccess.initial(), workspaceAvailable:teamAccess.workspaceAvailable,
    getSharedTemplates:templates.list,
    revoke({owns, snapshot}) {
      tasks.revoke(owns);
      sideChats.revoke(owns);
      for (const id of Object.keys(snapshot().byThread)) threadTitles.cancel(id);
      for (const [id, message] of approvals) {
        if (!owns(message.params?.threadId)) continue;
        approvals.delete(id);
        if (agent.status.status === "connected") {
          try { sendRaw({id, error:{code:-32600, message:"团队访问已撤销"}}); } catch {}
        }
      }
    }
  });
  const agent = createCodexAgent({
    defaultCwd, workspace, env:childEnvironment(), onMessage:receive,
    onSubtask:teamRuntime.observeSubtask,
    onDisconnect() {
      review.clear();
      approvals.clear();
      tasks.disconnect();
      sideChats.disconnect();
      threadTitles.disconnect();
    },
    onStatus() {
      broadcast(bridgeStatus());
    },
  });
  const {sendRaw, bridgeStatus, group:groupProjects, sideChats, threadTitles, review, generatedImages} = agent;
  const tasks = createTaskQueue({request, broadcast, workspace, approvals, releaseThread:agent.releaseThread});
  teamAccess.bindWorkspace(workspace, browseRoots, (next, previous) => {
    teamRuntime.configure(next);
    for (const client of sseClients) {
      if (!client.team || client.writableEnded) continue;
      if (!next.enabled || previous.session !== next.session) {
        client.end(eventData({type:"host/signedOut", disabled:!next.enabled}));
      } else {
        client.write(eventData(teamRuntime.listing()));
        if (client.spaceId && !teamRuntime.get(client.spaceId)) client.end();
      }
    }
  });
  const unsubscribe = templates.subscribe(() => {
    broadcast(library.snapshot());
    teamRuntime.refreshTemplates();
  });
  const teamStarts = new Set();
  const deleting = new Set();
  const permissionWrites = new Map();
  const fullReads = new Map();
  function receive(message) {
    if (message.method && message.params && (threadTitles.route(message) || sideChats.route(message))) return;
    if (message.method === "thread/started" && message.params?.thread?.parentThreadId) return;
    if (message.id !== undefined && message.method) {
      if (requestWaitingState(message)) approvals.set(message.id, message);
      broadcast({ type: "agent/request", payload: message });
      return;
    }
    if (message.method) {
      if (message.method === "serverRequest/resolved") approvals.delete(message.params?.requestId);
      if (message.method === "thread/archived" || message.method === "thread/deleted") {
        generatedImages.forget(message.params?.threadId);
      }
      if (message.method === "item/completed") generatedImages.observe(message.params?.threadId, [message.params?.item]);
      if (message.method === "turn/completed") generatedImages.observe(message.params?.threadId, message.params?.turn?.items);
      review.observeEvent(message.method, message.params);
      tasks.notify(message.method, message.params);
      broadcast({ type: "agent/notification", payload: message });
    }
  }

  function recordTurnItems(method, params, result) {
    if (method === "host/thread/live") generatedImages.observe(params.threadId, result?.turn?.items);
    if (!["thread/read", "thread/resume", "thread/turns/list"].includes(method)) return;
    const threadId = result?.thread?.id || params?.threadId;
    const turns = result?.thread?.turns || result?.data || [];
    if (typeof threadId !== "string" || !Array.isArray(turns)) return;
    for (const turn of turns) {
      generatedImages.observe(threadId, turn?.items);
      review.observeTurn(threadId, turn);
    }
  }

  function broadcast(data, spaceId) {
    const params = data.payload?.params;
    if (spaceId === undefined) {
      const threadId = data.threadId || data.queue?.threadId || params?.threadId || params?.thread?.id;
      spaceId = teamRuntime.eventSpace(threadId);
      if (spaceId === null) return;
      // Codex can announce a new thread before returning its ID to the caller.
      // Its creator will publish it after recording workspace membership.
      if (!spaceId && data.payload?.method === "thread/started" && teamStarts.size) return;
    }
    const shared = data.type === "bridge/status" || data.payload?.method === "account/rateLimits/updated" ||
      data.payload?.method === "account/updated";
    const text = eventData(data);
    for (const client of sseClients) {
      if (client.writableEnded || client.spaceId === null || (!shared && client.spaceId !== spaceId)) continue;
      client.write(text);
    }
  }

  function localAccount(req) {
    return !req.team && !req.headers["x-forwarded-for"] && !req.headers.forwarded && !req.headers["x-real-ip"] &&
      isLocalAccountRequest(req.socket.remoteAddress, req.headers.host, req.headers["sec-fetch-site"]);
  }

  // 先核实原生父链。刷新后可直接从子任务编号打开，不能把未知子任务当个人会话。
  async function checkThreadAccess(space, id) {
    const visited = new Set();
    for (;;) {
      if (visited.has(id)) throw new Error("会话归属无效");
      visited.add(id);
      const owner = teamRuntime.byThread(id);
      if (owner && owner !== space?.id) throw new Error("当前工作区找不到这条对话");
      await agent.assertOrdinaryThread(id);
      const task = teamRuntime.subtask(id);
      if (!task) {
        if (teamStarts.size) await Promise.all(teamStarts);
        return teamRuntime.assertThread(space, id);
      }
      if (space && task.cwd !== space.path) throw new Error("当前工作区找不到这条对话");
      id = task.parentId;
    }
  }

  async function browserRpc(method, params, req) {
    const {library, space} = req;
    const {threadId} = params;
    if (deleting.has(threadId)) throw new Error("正在删除会话，请稍候");
    if (threadTitles.owns(threadId)) throw new Error("自动命名会话不可访问");
    async function checkAvailable(mode, cwd) {
      await checkPermissionAvailable(mode, {request, cwd, threadId, workspace, team:!!space});
      if (space && !teamRuntime.active(space)) throw new Error("工作区已移除");
      if (deleting.has(threadId)) throw new Error("正在删除会话，请稍候");
    }
    if (method === "host/library") {
      if (params.action === "permission") {
        library.checkTurnPermission(threadId, params, true);
        await checkAvailable(params.mode);
        if (!permissionWrites.has(req)) throw new Error("会话已删除，未保存权限");
      }
      return library.update(params);
    }
    if (method === "host/thread/seen") {
      tasks.markSeen(threadId, params.unreadId);
      return {};
    }
    if (method === "host/thread/fork") return library.fork(params);
    if (method === "host/thread/regenerateTitle") return threadTitles.regenerate(params);
    if (method === "thread/name/set") {
      const name = params.name?.trim();
      if (!name || name.length > 120) throw new Error("会话名需在 1 至 120 字之间");
      threadTitles.cancel(threadId);
      return request(method, {threadId, name});
    }
    if (method === "host/thread/live") return agent.live(threadId);
    if (method === "account/logout" && !localAccount(req)) throw new Error("仅允许在服务器本机退出账号");
    if (method === "account/rateLimits/read") return agent.usageReader.read();
    // path 和 history 可以覆盖 threadId。普通入口只能恢复刚核对过的会话。
    if (method === "thread/resume") return tasks.resume({threadId, excludeTurns:true, cwd:req.space?.path});
    if (["turn/start","turn/steer","thread/compact/start","host/queue","host/skills"].includes(method)) {
      let authorizeTurn;
      if (method === "turn/start" || (method === "host/queue" && params.action === "add")) {
        const turn = method === "turn/start" ? params : params.turn;
        const {mode} = library.checkTurnPermission(threadId, turn?.threadPermission);
        turn.cwd = workspace(turn.cwd);
        if (turn.collaborationMode?.mode !== "plan") await checkAvailable(mode, turn.cwd);
        library.checkTurnModel(threadId, turn);
        authorizeTurn = incoming => {
          library.checkTurnPermission(threadId, incoming.threadPermission);
          return nativeTurnParams(incoming);
        };
      }
      const result = await tasks.rpc(method, params, authorizeTurn);
      if (method === "turn/start" && result.turn?.id) threadTitles.start(params);
      return result;
    }
    if (method === "thread/start") {
      const {threadPermission, planMode, model, sessionStartSource} = params;
      checkPermissionSelection(threadPermission, !!space);
      if (threadPermission.revision !== 0) throw new Error("新会话权限已失效，请重新选择");
      const cwd = workspace(params.cwd);
      await checkAvailable(threadPermission.mode, cwd);
      const policy = permissionPolicy(threadPermission.mode, {start:true, plan:planMode === true});
      const result = await request(method, {cwd, model, sessionStartSource, ...policy});
      threadTitles.register(result.thread);
      return result;
    }
    if (method === "permissionProfile/list") params.cwd = workspace(params.cwd);
    if (method === "thread/delete") {
      if (tasks.busy(threadId)) throw new Error("请等待当前任务结束，处理完队列和待确认事项后再删除");
      threadTitles.cancel(threadId);
      // 等待空闲进程退出时，其他窗口不能重新打开、发送或排队。
      deleting.add(threadId);
      try {
        if (await sideChats.hasAttached(threadId)) {
          throw new Error("这条主对话还关联旁聊（含归档），无法单独删除。请在 Codex CLI 确认如何处理。");
        }
        return await request(method, {threadId});
      }
      finally { deleting.delete(threadId); }
    }
    if (method === "thread/unarchive") return request(method, {threadId});
    if (method === "thread/archive") {
      if (tasks.hasQueue(threadId)) throw new Error("请先处理会话中的队列或压缩操作");
      threadTitles.cancel(threadId);
      const {thread} = await request("thread/read", {threadId, includeTurns: false});
      if (thread.status?.type === "active") throw new Error("请等待当前任务结束后再归档");
      const result = await request(method, {threadId});
      // 归档后不能被置顶列表重新补回，保留历史分支关系。
      if (library.snapshot().pins.includes(threadId)) library.update({action: "unpin", threadId});
      return result;
    }
    // 已分别核对工作区和会话归属。只合并相同的旧版历史读取，不缓存结果。
    if (method === "thread/read" && typeof threadId === "string" && params.includeTurns === true &&
        Object.keys(params).length === 2) {
      const key = JSON.stringify([req.space?.id, threadId]);
      if (!fullReads.has(key)) {
        fullReads.set(key, request(method, params).finally(() => fullReads.delete(key)));
      }
      return {...await fullReads.get(key)};
    }
    return request(method, params);
  }

  // 列表和全文搜索都要等团队新会话登记完归属，再筛选可见记录。
  async function visibleThreads(threads, space, pins) {
    if (teamStarts.size) await Promise.all(teamStarts);
    if (pins) await pins.addPinned(threads);
    const visible = threads.filter(thread => teamRuntime.visible(space, thread));
    return space ? visible : groupProjects(visible);
  }

  async function dispatchRpc(payload, req) {
    const {id, method} = payload;
    const {space, library} = req;
    let starting;
    try {
      const input = checkBrowserRpc(method, payload.params || {}, !!space);
      if (method === "host/library" && input.action === "permission") permissionWrites.set(req, input.threadId);
      // 本地撤回和取消置顶即使原记录已不可用，也不能卡在原生读取上。
      const localOnly = method === "host/thread/seen" || (method === "host/library" && input.action === "unpin") ||
        (method === "host/queue" && ["cancel","withdraw","pause"].includes(input.action));
      if (input.threadId && !localOnly) {
        await checkThreadAccess(space, input.threadId);
        if (space && !teamRuntime.active(space)) throw new Error("工作区已移除");
      }
      const params = teamRuntime.rpc(space, method, input);
      const creating = space && ["thread/start","host/thread/fork"].includes(method);
      if (creating) {
        starting = Promise.withResolvers();
        teamStarts.add(starting.promise);
      }
      const result = await browserRpc(method, params, req);
      if (method === "thread/start") {
        result.threadPermission = library.register(result.thread?.id, input.groupId, params.threadPermission.mode);
      }
      if (creating && result.thread?.id) {
        broadcast({type:"agent/notification", payload:{method:"thread/started", params:{thread:result.thread}}}, space.id);
      }
      if (space && !teamRuntime.active(space)) throw new Error("工作区已移除");
      if (method === "thread/list" && Array.isArray(result.data)) {
        const pins = !params.archived && !params.cursor ? library : null;
        result.data = await visibleThreads(result.data, space, pins);
      } else if (space && method === "thread/read" && teamRuntime.subtask(params.threadId)) {
        teamRuntime.assertThread(space, params.threadId, true);
        result.thread = {...result.thread, sideTask:true, readOnly:true};
      } else if (!space && ["thread/start", "thread/read", "thread/unarchive"].includes(method) && result.thread) {
        [result.thread] = await groupProjects([result.thread]);
      }
      if (method === "thread/delete" || method === "thread/archive") {
        tasks.clearUnread(params.threadId);
        if (method === "thread/delete") {
          // 权限查询可能比整次删除更慢，原来没有记录的会话也不能被第 0 版的迟到写入恢复。
          for (const [pending, threadId] of permissionWrites) if (threadId === params.threadId) permissionWrites.delete(pending);
          library.forget(params.threadId);
        }
        generatedImages.forget(params.threadId);
      }
      recordTurnItems(method, params, result);
      if ((method === "thread/read" || method === "host/thread/live") && !(space && teamRuntime.subtask(params.threadId))) {
        return {type:"rpc/result", id, result:{...result, threadPermission:library.threadPermission(params.threadId)}};
      }
      return { type: "rpc/result", id, result };
    } catch (error) {
      return rpcErrorPayload(id, error);
    } finally {
      permissionWrites.delete(req);
      if (starting) { teamStarts.delete(starting.promise); starting.resolve(); }
    }
  }

  async function answerRequest({requestId, error, result}, space) {
    const approval = approvals.get(requestId);
    if (!approval) throw new Error("Approval is no longer pending");
    teamRuntime.assertThread(space, approval.params?.threadId);
    await sendRaw(error ? {id:requestId, error} : {id:requestId, result});
    approvals.delete(requestId);
    return {type:"ack"};
  }

  async function readBody(req, limit) {
    if (Number(req.headers["content-length"]) > limit) { req.resume(); return null; }
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      size += chunk.length;
      if (size > limit) { req.resume(); return null; }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }

  async function readJsonBody(req, limit) {
    const body = await readBody(req, limit);
    if (!body) throw new Error("Bridge payload too large");
    try { return JSON.parse(body.toString("utf8") || "{}"); }
    catch { throw new Error("Invalid JSON payload"); }
  }

  function passwordSetupRequired() {
    return !localhostOnly && !admin.secret;
  }

  function canSetPassword(req) {
    if (!setupHost) return true;
    // Use the bound socket and direct peer, never proxy-provided addresses.
    return req.socket.localAddress === setupHost &&
      !req.headers["x-forwarded-for"] && !req.headers.forwarded && !req.headers["x-real-ip"];
  }

  function browserPasswordConfigured() {
    return Boolean(environmentPassword || admin.managedPassword || accessToken);
  }

  function requestMatchesSecret({headers}, submittedPassword, expectedSecret) {
    // A login form must supply its own password, even on loopback or with a valid cookie.
    return !!submittedPassword && !!expectedSecret && isRequestAuthorized({
      hostHeader:headers.host, origin:headers.origin, fetchSite:headers["sec-fetch-site"],
      authorization:"Bearer " + submittedPassword, accessToken:expectedSecret, allowLoopback:false,
    });
  }

  function validBrowserPassword(req, submittedPassword) {
    if (environmentPassword) return requestMatchesSecret(req, submittedPassword, environmentPassword);
    if (admin.managedPassword) {
      if (!requestMatchesSecret(req, submittedPassword, submittedPassword)) return false;
      return verifyStoredPassword(submittedPassword, admin.managedPassword);
    }
    return requestMatchesSecret(req, submittedPassword, accessToken);
  }

  function sendJson(res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    });
    res.end(body);
  }

  function sendError(res, status, error, extraHeaders) {
    sendJson(res, status, { error: error instanceof Error ? error.message : String(error) }, extraHeaders);
  }

  function methodNotAllowed(res, allow) {
    sendError(res, 405, "Method not allowed", { allow });
  }

  function issueBrowserSession(req, res) {
    const secret = req.team ? teamAccess.secret() : admin.secret;
    if (!secret) throw new Error("Authentication is not configured");
    const session = createPasswordSession(secret);
    sendJson(res, 200, { ok: true }, {
      "set-cookie": passwordSessionCookie(session.token, { secure: Boolean(req.socket.encrypted), team:req.team, agent:req.agent }),
    });
  }

  function encodeContentDispositionFilename(filename) {
    return encodeURIComponent(filename).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  }

  const clientConfig = {browseRoots, uploadsDir, home:homeDir, defaultCwd, projectless};
  const installIconPath = /^\/icons\/[a-z0-9-]+\.png$/;
  const loginEntry = "/app/login.js";
  const mainEntry = "/app/main.js";
  const shellAssets = ["/app/styles/base.css", "/app/styles/skins.css", "/icons/favicon.svg", "/manifest.webmanifest"];
  // 登录前只开放页面外壳和登录入口所需的两个模块。
  const loginAssets = new Set([...shellAssets, loginEntry, "/app/ui/brand.js", "/app/ui/i18n.js"]);
  const versionedAssets = new Set([...shellAssets, loginEntry, mainEntry]);
  const isVersionedAsset = path => versionedAssets.has(path) || installIconPath.test(path);

  function sendShell(req, res, authenticated, spaceId) {
    const shell = publicAsset("/", publicDir);
    if (!shell) return res.writeHead(404).end("Not found");
    let startup = "";
    if (authenticated) {
      const config = req.team ? teamRuntime.clientConfig(spaceId) : clientConfig;
      startup = `<meta name="webui-config" content="${encodeURIComponent(JSON.stringify(config))}">`;
    } else if (req.team) {
      startup = '<meta name="webui-team">';
    } else if (passwordSetupRequired()) {
      startup = canSetPassword(req) ? '<meta name="webui-setup">' : '<meta name="webui-waiting">';
    }
    const html = shell.body.toString("utf8")
      .replace("__ENTRY__", authenticated ? mainEntry : loginEntry)
      .replace(/(href|src)="(\/[^"]+)"/g, (tag, attr, path) => {
        const version = isVersionedAsset(path) && publicAsset(path, publicDir)?.version;
        return version ? `${attr}="${path}?v=${version}"` : tag;
      })
      .replace("__STARTUP__", startup);
    res.writeHead(200, { "content-type": mime[".html"], "cache-control": "private, no-store" });
    res.end(html);
  }

  async function handleHttp(req, res, {pathname, searchParams}) {
    let decodedPathname = pathname;
    try { decodedPathname = decodeURIComponent(pathname); } catch {}
    const secret = req.team ? teamAccess.secret() : admin.secret;
    const authenticated = isAuthorizedHttpRequest(req, secret, !req.team, req.team);
    const spaceId = searchParams.get("workspace");
    if (decodedPathname === "/" || decodedPathname === "/index.html") {
      sendShell(req, res, authenticated, spaceId);
      return;
    }
    if (pathname === "/api/auth/status") {
      return sendJson(res, 200, {
        setupRequired: !req.team && passwordSetupRequired() && !authenticated && canSetPassword(req),
        setupPending: !req.team && passwordSetupRequired() && !authenticated && !canSetPassword(req),
        passwordRequired: req.team || browserPasswordConfigured(),
        authenticated,
      });
    }
    if (pathname === "/api/auth/setup") {
      if (req.team) return sendError(res, 403, "只有管理员可以设置团队密码");
      if (!canSetPassword(req)) return sendError(res, 403, "Password setup is unavailable on this network");
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let payload;
      try { payload = await readJsonBody(req, 4096); }
      catch (error) { return sendError(res, 400, error instanceof Error ? error : "Invalid setup request"); }
      const submittedPassword = typeof payload?.password === "string" ? payload.password : "";
      if (submittedPassword.length < 12 || submittedPassword.length > 256) {
        return sendError(res, 400, "Password must be between 12 and 256 characters");
      }
      if (!requestMatchesSecret(req, submittedPassword, submittedPassword)) {
        return sendError(res, 403, "Password setup request was rejected");
      }
      if (!passwordSetupRequired() || admin.settingUp) {
        return sendError(res, 409, "Password setup is no longer available");
      }
      if (teamAccess.matchesPassword(submittedPassword)) return sendError(res, 400, "管理员密码不能与团队密码相同");
      admin.settingUp = true;
      try {
        const credential = createStoredPassword(submittedPassword);
        saveStoredPassword(managedPasswordPath, credential);
        admin.managedPassword = credential;
        admin.secret = storedPasswordSessionSecret(credential);
        issueBrowserSession(req, res);
      } catch (error) {
        if (error?.code === "EEXIST") {
          try {
            admin.managedPassword = loadStoredPassword(managedPasswordPath);
            admin.secret = storedPasswordSessionSecret(admin.managedPassword);
          } catch { /* Keep the original exclusive-create failure as the response. */ }
          sendError(res, 409, "Password setup is no longer available");
        } else {
          console.error("[easy-codex] password setup failed", error);
          sendError(res, 500, "Unable to save the password");
        }
      } finally {
        admin.settingUp = false;
      }
      return;
    }
    if (pathname === "/api/auth/login") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      let payload;
      try { payload = await readJsonBody(req, 4096); }
      catch { return sendError(res, 401, "Incorrect password"); }
      const submittedPassword = typeof payload?.password === "string" ? payload.password : "";
      const valid = req.team
        ? secret && teamAccess.allows() && secret === teamAccess.secret() &&
          requestMatchesSecret(req, submittedPassword, submittedPassword) && teamAccess.matchesPassword(submittedPassword)
        : validBrowserPassword(req, submittedPassword);
      if (!valid) return sendError(res, 401, "Incorrect password");
      issueBrowserSession(req, res);
      return;
    }
    if (!authenticated && !loginAssets.has(pathname) && !installIconPath.test(pathname)) {
      if (req.team) sendError(res, 401, "请重新登录团队空间");
      else unauthorizedResponse(res);
      return;
    }
    if (pathname === "/api/reconnect") {
      if (req.team) return sendError(res, 403, "只有管理员可以重新连接");
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (agent.status.status === "disconnected") agent.connect();
      return sendJson(res, 200, {ok:true, agent:"codex", status:agent.status.status});
    }
    if (pathname === "/api/team-settings") {
      if (req.team) return sendError(res, 403, "只有管理员可以管理团队");
      try {
        if (req.method === "GET") return sendJson(res, 200, teamAccess.status());
        if (req.method !== "POST") return methodNotAllowed(res, "GET, POST");
        if (req.headers["content-type"] !== "application/json") return sendError(res, 415, "请使用 JSON");
        return sendJson(res, 200, await teamAccess.update(await readJsonBody(req, 16384)));
      } catch (error) { return sendError(res, 400, error); }
    }
    const space = req.team ? teamRuntime.get(spaceId) : null;
    const revoked = () => req.team && (!teamAccess.allows() || secret !== teamAccess.secret() ||
      (space && !teamRuntime.active(space)));
    if (req.team && pathname.startsWith("/api/") && !space && !["/api/health", "/api/events"].includes(pathname)) {
      return sendError(res, 403, "该工作区已不可用，请重新选择");
    }
    req.space = space;
    req.library = space?.library || library;
    const roots = space ? [space.path] : browseRoots;
    const cwd = space?.path || defaultCwd;
    const uploads = space?.uploads || uploadsDir;
    if (pathname === "/api/events") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "x-content-type-options": "nosniff",
      });
      if (!req.team || space) agent.connect();
      res.flushHeaders?.();
      res.write("retry: 1000\n\n");
      res.team = req.team;
      // null is a team page waiting for a workspace. The empty string is
      // reserved for admin events and must never match that page.
      res.spaceId = req.team ? space?.id ?? null : "";
      res.authenticated = () => !revoked() && isAuthorizedHttpRequest(req, req.team ? teamAccess.secret() : admin.secret, !req.team, req.team);
      sseClients.add(res);
      res.once("close", () => sseClients.delete(res));
      if (req.team) res.write(eventData(teamRuntime.listing()));
      if (req.team && !space) return;
      const allowed = id => teamRuntime.eventSpace(id) === res.spaceId;
      res.write(eventData({type:"host/unreads", entries:tasks.unread().filter(([id]) => allowed(id))}));
      res.write(eventData({type:"host/queues", queues:tasks.snapshot().filter(row => allowed(row.threadId))}));
      res.write(eventData(req.library.snapshot({includeModels:true})));
      res.write(eventData(bridgeStatus()));
      // Reconcile approval cards after EventSource reconnects, even if a reply was lost.
      res.write(eventData({ type: "bridge/approvals", requests: [...approvals.values()].filter(msg => allowed(msg.params?.threadId)) }));
      return;
    }
    if (pathname === "/api/rpc" || pathname === "/api/respond" || pathname === "/api/side-chat" || pathname === "/api/side-tasks") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      try {
        const payload = await readJsonBody(req, 4 * 1024 * 1024);
        if (revoked()) return sendError(res, 403, "团队访问已变更");
        if (pathname === "/api/side-chat" || pathname === "/api/side-tasks") {
          const {threadId} = payload;
          teamRuntime.assertThread(space, threadId);
          await checkThreadAccess(space, threadId);
          if (revoked()) return sendError(res, 403, "团队访问已变更");
          if (deleting.has(threadId)) throw new Error("正在删除会话，请稍候");
          if (pathname === "/api/side-tasks") {
            return respond(() => listSubtasks(request, threadId, child =>
              teamRuntime.byThread(child.id) === (space?.id || "") && (!space || child.cwd === space.path)));
          }
          const result = await sideChats.handle(payload, res, {expectedCwd:space?.path, revoked});
          if (res.headersSent || res.destroyed) return;
          if (revoked()) return sendError(res, 403, "团队访问已变更");
          if (result) sendJson(res, 200, result);
          return;
        }
        const reply = pathname === "/api/rpc" ? await dispatchRpc(payload, req) : await answerRequest(payload, space);
        if (revoked()) return sendError(res, 403, "团队访问已变更");
        sendJson(res, 200, reply);
      } catch (error) {
        sendError(res, 400, error);
      }
      return;
    }
    if (pathname === "/api/cli-update") {
      if (req.method !== "GET") return methodNotAllowed(res, "GET");
      const version = await agent.cliUpdate();
      if (revoked()) return sendError(res, 403, "团队访问已变更");
      return sendJson(res, 200, {version});
    }
    if (pathname === "/api/health") {
      const {status, error} = bridgeStatus();
      return sendJson(res, 200, { ok:status !== "disconnected", agent:"codex", status, error, version:"0.1.0" });
    }
    // All workspace reads and patch results must belong to the still active share.
    async function respond(load) {
      try {
        const result = await load();
        if (!revoked()) return sendJson(res, 200, result);
      } catch (error) {
        if (!revoked()) return sendError(res, 400, error);
      }
      sendError(res, 403, "团队访问已变更");
    }
    if (pathname === "/api/workspace/context") {
      return respond(() => readWorkspaceContext(searchParams.get("cwd") || cwd, roots));
    }
    if (pathname === "/api/threads/search") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      let search;
      try {
        search = parseThreadSearch(await readJsonBody(req, 8192));
        if (revoked()) return sendError(res, 403, "团队访问已变更");
      } catch (error) {
        return sendError(res, 400, error);
      }
      try {
        const result = await searchThreads({
          request:space ? (method, params) => request(method, method === "thread/list" ? {...params, cwd:space.path} : params) : request,
          signal:controller.signal,
          group:threads => visibleThreads(threads, space)
        }, search);
        if (!res.destroyed && revoked()) return sendError(res, 403, "团队访问已变更");
        if (!res.destroyed) sendJson(res, 200, result);
      } catch {
        if (!res.destroyed) sendError(res, 502, "无法读取历史会话，请稍后重试");
      }
      return;
    }
    if (pathname === "/api/files/search") {
      return respond(async () => {
        const searchCwd = searchParams.get("cwd") || cwd;
        const query = searchParams.get("query") || "";
        const items = await searchWorkspaceFiles(searchCwd, query, {allowedRoots:roots, limit:30});
        return {cwd:searchCwd, query, items};
      });
    }
    if (pathname === "/api/files/upload") {
      const reply = (status, payload) => sendJson(res, status, payload, { allow: "POST" });
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      if (req.headers["content-type"] !== "application/octet-stream") {
        return reply(415, { error: "Expected a binary file upload" });
      }
      const name = basename((searchParams.get("name") || "").replaceAll("\\", "/"))
        .replace(/[\u0000-\u001f\u007f]/g, "_");
      if (!name || name === "." || name === ".." || Buffer.byteLength(name) > 255) {
        return reply(400, { error: "Invalid file name" });
      }
      let directory;
      try {
        const body = await readBody(req, MAX_UPLOAD_BYTES);
        if (!body) return reply(413, {error:`单个附件不能超过 ${UPLOAD_LIMIT_LABEL}`});
        if (revoked()) return reply(403, {error:"团队访问已变更"});
        await mkdir(uploads, {recursive:true, mode:0o700});
        if (!(await lstat(uploads)).isDirectory()) throw new Error("Upload directory is unavailable");
        directory = await mkdtemp(join(uploads, "attachment-"));
        const path = join(directory, name);
        await writeFile(path, body, { flag: "wx", mode: 0o600 });
        if (revoked()) return reply(403, {error:"团队访问已变更"});
        reply(201, { path });
      } catch {
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
        reply(500, { error: "Could not save the attachment" });
      }
      return;
    }
    if (pathname === "/api/files/download" || pathname === "/api/images/local" || pathname === "/api/videos/local") {
      const image = pathname === "/api/images/local";
      const video = pathname === "/api/videos/local";
      if (req.method !== "GET" && !((image || video) && req.method === "HEAD")) {
        return methodNotAllowed(res, image || video ? "GET, HEAD" : "GET");
      }
      const resolveFile = image ? resolveLocalImage : video ? resolveLocalVideo : resolveLocalFile;
      try {
        const path = searchParams.get("path"), threadId = searchParams.get("threadId");
        if (image && threadId) teamRuntime.assertThread(space, threadId, true);
        const generated = image && threadId && generatedImages.lookup(threadId, path);
        const file = generated || resolveFile(teamRuntime.uploadFor(space, path), {
          cwd: searchParams.get("cwd") || cwd,
          home: space?.path || homeDir,
          allowedRoots: space ? [space.path, uploads] : image ? imageRoots : fileRoots,
          mediaShares,
          checkPath: candidate => allowDownload(candidate, uploads),
        });
        if ((video && searchParams.has("poster")) || (image && searchParams.has("thumbnail"))) {
          const poster = await mediaThumbnail(file);
          if (!poster && video) return sendError(res, 404, "Poster unavailable");
          if (revoked()) return sendError(res, 403, "团队访问已变更");
          if (generated) teamRuntime.assertThread(space, threadId, true);
          if (poster) {
            res.writeHead(200, {
              "content-type": image ? "image/webp" : "image/jpeg", "content-length": poster.length,
              "cache-control": "private, no-cache",
              "cross-origin-resource-policy": "same-origin", "x-content-type-options": "nosniff",
            });
            return res.end(poster);
          }
          // Never follow a replacement symlink when falling back after a queued decode.
          if (realpathSync(file.path) !== file.path) return sendError(res, 404, "Image unavailable");
        }
        const disposition = video || (image && !searchParams.has("download")) ? "inline" : 'attachment; filename="download"';
        const headers = {
          "content-type": file.contentType || "application/octet-stream",
          "content-length": String(file.size),
          "content-disposition": `${disposition}; filename*=UTF-8''${encodeContentDispositionFilename(file.filename)}`,
          "cache-control": image ? "private, no-cache" : "no-store",
          "cross-origin-resource-policy": "same-origin",
          "x-content-type-options": "nosniff",
        };
        if (video) headers["accept-ranges"] = "bytes";
        if (image || video) headers.etag = `"${video ? file.version : mediaVersion(file)}"`;
        if (req.method === "HEAD") return res.writeHead(200, headers).end();
        let range;
        if (video && req.headers.range && (!req.headers["if-range"] || req.headers["if-range"] === headers.etag)) {
          range = videoRange(req.headers.range, file.size);
          if (!range) {
            return res.writeHead(416, { "accept-ranges": "bytes", "content-range": `bytes */${file.size}`,
              "content-length": 0, "cache-control": "no-store" }).end();
          }
          headers["content-range"] = `bytes ${range.start}-${range.end}/${file.size}`;
          headers["content-length"] = String(range.end - range.start + 1);
        }
        res.writeHead(range ? 206 : 200, headers);
        const stream = createReadStream(file.path, range);
        stream.once("error", () => res.destroy());
        res.once("close", () => stream.destroy());
        stream.pipe(res);
      } catch {
        sendError(res, 404, image ? "Image unavailable" : "File unavailable");
      }
      return;
    }
    if (pathname === "/api/account" || pathname === "/api/account/avatar") {
      if (req.team && pathname === "/api/account/avatar") return sendError(res, 403, "团队成员无法查看管理员头像");
      const remote = !localAccount(req);
      const options = {remote, team:req.team, refresh:!remote && searchParams.get("refresh") === "1"};
      try {
        if (pathname === "/api/account") {
          const account = await agent.account.get(options);
          return sendJson(res, 200, req.team ? {type:account?.type ?? "unknown", remote:true} : account);
        }
        const avatar = await agent.account.avatar(options);
        if (!avatar) return sendError(res, 404, "No profile avatar");
        res.writeHead(200, {
          "content-type": avatar.contentType,
          "content-length": String(avatar.body.byteLength),
          "cache-control": "private, max-age=300",
          "x-content-type-options": "nosniff",
        });
        res.end(avatar.body);
      } catch (error) {
        console.warn("[easy-codex] account request failed");
        if (pathname === "/api/account/avatar") return sendError(res, 502, "Profile avatar unavailable");
        sendJson(res, 200, req.team ? {type:"unknown", remote:true} : await agent.account.fallback({remote}));
      }
      return;
    }
    if (pathname === "/api/folders") {
      return respond(() => {
        const workspaceRoot = searchParams.get("workspaceRoot");
        const sharing = !req.team && searchParams.get("sharing") === "1";
        const allowedRoots = sharing ? teamAccess.sharedRoots() : roots;
        const folderRoots = workspaceRoot ? [resolveBrowsePath(workspaceRoot, allowedRoots, homeDir)] : allowedRoots;
        return listFolders(searchParams.get("path") || workspaceRoot || space?.path || "~", folderRoots, {
          home:homeDir,
          includeFiles: Boolean(workspaceRoot),
          includeHidden: !workspaceRoot && searchParams.get("hidden") === "1",
        });
      });
    }
    if (pathname === "/api/review/patch") {
      if (req.method !== "POST") return methodNotAllowed(res, "POST");
      return respond(async () => {
        const payload = review.parse(await readJsonBody(req, 2_000_000));
        if (revoked()) throw new Error("团队访问已变更");
        teamRuntime.assertThread(space, payload.threadId);
        return review.apply(payload, async threadId => {
          const {thread} = await request("thread/read", {threadId, includeTurns:false});
          if (revoked()) throw new Error("团队访问已变更");
          const cwd = thread?.cwd;
          if (typeof cwd !== "string" || !cwd) throw new Error("Thread working directory is unavailable");
          if (space && cwd !== space.path) throw new Error("工作区已变更");
          return {cwd, roots:space ? [space.path] : reviewRoots};
        });
      });
    }
    const asset = publicAsset(pathname, publicDir);
    if (!asset) return res.writeHead(404, {"content-type":"text/plain; charset=utf-8"}).end("Not found");
    const {type, version, body} = asset;
    const immutable = isVersionedAsset(pathname) && searchParams.get("v") === version;
    const compress = asset.compressible &&
      /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers["accept-encoding"] || "");
    const tag = `"${version}${compress ? "-gz" : ""}"`;
    const headers = {
      "content-type": type,
      "x-content-type-options": "nosniff",
      "cache-control": immutable ? "private, max-age=31536000, immutable" : "private, no-cache",
      vary: "Accept-Encoding",
      etag: tag
    };
    if (req.headers["if-none-match"] === tag) return res.writeHead(304, headers).end();
    if (compress) {
      headers["content-encoding"] = "gzip";
      asset.gzip ??= gzipSync(body);
    }
    res.writeHead(200, headers);
    res.end(compress ? asset.gzip : body);
  }

  const sseKeepalive = setInterval(() => {
    for (const client of sseClients) {
      if (client.writableEnded) continue;
      if (!client.authenticated()) client.end('data: {"type":"host/signedOut"}\n\n');
      else if (client.team && client.spaceId && !teamRuntime.get(client.spaceId)) client.end(eventData(teamRuntime.listing()));
      else client.write(": keepalive\n\n");
    }
  }, 25_000);
  sseKeepalive.unref();

  return {
    handleHttp,
    async close() {
      clearInterval(sseKeepalive);
      unsubscribe();
      for (const client of sseClients) client.end();
      sseClients.clear();
      await agent.close();
    },
  };
}
