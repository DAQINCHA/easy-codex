import { bridgeErrorCode, bridgeErrorMessage, createBridgeError, THREAD_PAGING_UNSUPPORTED } from "../../public/shared/bridge-errors.js";
import { execFile } from "node:child_process";
import { pendingRequests, signalGroup, spawnGroup } from "./stdio.js";
import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { resolveSafeRegularFile } from "../security/server-security.js";
import { codexHome, setting } from "../config.js";
import { LiveSessionStore } from "../threads/live-session.js";
import { createAccountIdentityLoader, fetchProfileAvatar, resolveAccountIdentity, toPublicAccountIdentity } from "../account/profile.js";
import { createSidebarProjects } from "../workspace/sidebar-projects.js";
import { createSideChats } from "../threads/side-chat.js";
import { isNativeSideChat } from "../threads/native-side-chats.js";
import { createThreadTitles } from "../threads/titles.js";
import { createUsageReader } from "../account/usage.js";
import { createGeneratedImages } from "../media.js";
import { createReview } from "../review.js";

// 只提示更高的稳定版。相同版本号的正式版高于预发布版，构建信息不参与比较。
export function availableUpdate(current, latest) {
  const installed = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(current);
  const stable = typeof latest === "string" && /^v?(\d+)\.(\d+)\.(\d+)$/.exec(latest);
  if (!installed || !stable) return null;
  const version = stable.slice(1).join(".");
  for (let i = 1; i <= 3; i++) {
    const difference = Number(stable[i]) - Number(installed[i]);
    if (difference) return difference > 0 ? version : "";
  }
  return installed[4] ? version : "";
}

function threadStatus(status) {
  return typeof status === "string" ? {type:status} : status || {type:"notLoaded"};
}

// 子任务也有独立会话，只有可确认来源的主会话才发桌面通知。
export function markThread(thread) {
  thread.isMainThread = !thread.ephemeral && !thread.sideTask && !thread.parentThreadId &&
    !isNativeSideChat(thread) && thread.threadSource !== "subagent" && !thread.source?.subAgent &&
    ["cli", "vscode", "appServer", "exec"].includes(thread.source);
  thread.status = threadStatus(thread.status);
  return thread;
}

// Keep the full account and upstream avatar URL local to this adapter.
function createAccount(request) {
  const loader = createAccountIdentityLoader(async refreshToken => {
    const response = await request("account/read", {refreshToken});
    return resolveAccountIdentity(response);
  });
  async function get({remote, team, refresh}) {
    if (team) {
      const {account} = await request("account/read", {refreshToken:false}).catch(() => ({}));
      return {type:account?.type ?? "unknown", remote:true};
    }
    return toPublicAccountIdentity(await loader.get(!remote && refresh), {remote});
  }
  async function avatar({remote, refresh}) {
    const {imageUrl} = await loader.get(!remote && refresh);
    return imageUrl ? fetchProfileAvatar(imageUrl) : null;
  }
  async function fallback({remote}) {
    const identity = await resolveAccountIdentity({account:null, requiresOpenaiAuth:true});
    return toPublicAccountIdentity(identity, {remote});
  }
  return {get, avatar, fallback, invalidate:loader.invalidate};
}

// Codex multiplexes conversations through a single app-server. Only boot it
// after a logged-in page subscribes, never on a health or static file request.
export function createCodexAgent({ defaultCwd, workspace, onMessage, onStatus, onDisconnect, onSubtask, env }) {
  const bin = setting("CODEX_BIN") || "codex";
  let child, ready, restart, closed = false, nextId = 0;
  const pending = pendingRequests(sendRaw);
  const status = { status: "connecting", cliVersion: "" };
  let home = codexHome(env);
  const sessionsRoot = () => join(home, "sessions");
  const generatedRoot = () => join(home, "generated_images");
  const generatedImages = createGeneratedImages(generatedRoot, env.HOME || process.cwd());
  const review = createReview();
  const liveSessions = new LiveSessionStore();
  const projects = createSidebarProjects(request);
  const group = threads => projects.group(threads, home);
  const account = createAccount(request);
  const usageReader = createUsageReader(request, sessionsRoot);
  const threadTitles = createThreadTitles({request, sendRaw});
  const sideChats = createSideChats({request, sendRaw, workspace, sessionsRoot, releaseThread});

  function observeThread(thread, rememberPath = true) {
    markThread(thread);
    if (isNativeSideChat(thread)) return sideChats.observe(thread);
    if (thread.ephemeral) return;
    if (thread.parentThreadId) onSubtask?.(thread);
    if (rememberPath) liveSessions.rememberThread(thread);
  }

  // 不能只按本次启动后打开过的编号拦截。CLI 创建的旁聊可能从未在本页出现过。
  async function assertOrdinaryThread(threadId) {
    if (!threadId || typeof threadId !== "string") throw new Error("请先打开会话");
    if (sideChats.owns(threadId)) throw new Error("旁聊只能在旁聊面板中操作");
    if (liveSessions.pathFor(threadId)) return;
    const {thread} = await request("thread/read", {threadId, includeTurns:false});
    if (thread?.id !== threadId || thread.ephemeral || isNativeSideChat(thread)) {
      throw new Error("当前入口无法访问这条对话");
    }
  }

  async function live(threadId) {
    if (typeof threadId !== "string" || !threadId) throw new Error("Invalid thread id");
    if (!liveSessions.pathFor(threadId)) await request("thread/read", {threadId, includeTurns:false});
    const path = liveSessions.pathFor(threadId);
    if (!path) return {active:false, turn:null, lastEventAt:null};
    const root = sessionsRoot();
    const rel = relative(root, resolve(path));
    const safePath = rel && !rel.startsWith("..") ? resolveSafeRegularFile(root, rel) : null;
    if (!safePath) throw new Error("Thread rollout is outside the Codex sessions directory");
    return liveSessions.read(safePath);
  }

  function notifyStatus() {
    projects.invalidate();
    onStatus();
  }

  function sendRaw(message) {
    if (!child?.stdin.writable || closed) throw new Error("Codex 未连接");
    child.stdin.write(JSON.stringify(message) + "\n");
  }

  function call(method, params) {
    return pending.send({id:++nextId, method, params}, 30000, "Codex 请求超时 " + method);
  }

  function receive(message) {
    const {id, method, params, error, result} = message;
    const item = id !== undefined && ("result" in message || "error" in message) && pending.take(id);
    if (item) {
      if (error && item.method === "thread/turns/list" && error.code === -32601) {
        item.reject(createBridgeError(error, THREAD_PAGING_UNSUPPORTED));
      } else if (error && item.method === "thread/inject_items") {
        // 只有原生明确拒绝初始化才允许清理空记录，超时和断线都没有这个回执。
        item.reject(createBridgeError(error, "side_chat_init_rejected"));
      } else if (error) item.reject(createBridgeError(error));
      else {
        // 同一批输出里紧跟着的通知也必须按真实会话归属分流。
        if (result?.thread) observeThread(result.thread);
        item.resolve(result);
      }
      return;
    }
    if (!method) return;
    if (id === undefined) {
      if (method === "thread/archived" || method === "thread/deleted") liveSessions.forgetThread(params?.threadId);
      if (method === "project/changed" || method === "thread/project/updated") projects.invalidate();
      if (method === "account/updated") {
        account.invalidate();
        usageReader.invalidate();
      }
      if (method === "account/rateLimits/updated") {
        const limitId = params?.rateLimits?.limitId;
        if (limitId && limitId !== "codex") return;
        usageReader.update(params?.rateLimits);
      }
    }
    if (method === "account/updated" || method === "account/rateLimits/updated") {
      message.params = {};
    } else if (method === "error") {
      const value = params?.error || params?.message;
      const detail = {code:bridgeErrorCode(value), message:bridgeErrorMessage(value, "任务出错了")};
      message.params = {...params, error:detail, message:detail.message};
    } else if (method === "thread/started" && params?.thread) {
      observeThread(params.thread);
    } else if (method === "thread/status/changed" && params) {
      params.status = threadStatus(params.status);
    }
    onMessage(message);
  }

  function connect() {
    if (closed || child) return;
    try { startServer(); }
    catch {
      status.status = "disconnected";
      status.cliVersion = "";
      status.error = "Codex 连接失败，请检查安装路径和工作区";
      onDisconnect();
      notifyStatus();
      restart = setTimeout(connect, 30000);
      restart.unref();
    }
  }

  function startServer() {
    clearTimeout(restart);
    if (status.status === "disconnected") {
      status.status = "connecting";
      delete status.error;
      notifyStatus();
    }
    const options = {cwd:defaultCwd, env, windowsHide:true};
    // Drop the native writer as soon as the last subscription is released.
    // This applies to our app-server only, never to the user's CLI settings.
    const args = ["app-server", "--stdio", "-c", "thread_unload_delay_secs=0"];
    const proc = child = spawnGroup(bin, args, options, failed => {
      child = null;
      status.status = "disconnected";
      status.cliVersion = "";
      status.error = failed ? "无法启动 Codex，请检查安装路径" : "Codex 已断开，正在重连";
      pending.disconnect(failed ? status.error : "Codex 已断开");
      liveSessions.clear();
      account.invalidate();
      onDisconnect();
      if (!closed) {
        notifyStatus();
        restart = setTimeout(connect, failed ? 30000 : 3000);
        restart.unref();
      }
    });
    // 每个子进程独立保留半行。大图可能跨数千块，只扫描新到的文本。
    const fragments = [];
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", chunk => {
      let start = 0, index;
      while ((index = chunk.indexOf("\n", start)) >= 0) {
        let line = chunk.slice(start, index);
        start = index + 1;
        if (fragments.length) {
          fragments.push(line);
          line = fragments.join("");
          fragments.length = 0;
        }
        if (!line.trim()) continue;
        try { receive(JSON.parse(line)); }
        catch { console.error("[Easy Codex] 无法处理 Codex 消息"); }
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
    });
    ready = call("initialize", {
      clientInfo:{name:"easy-codex", title:"Easy Codex", version:"0.1.0"},
      capabilities:{experimentalApi:true},
    }).then(info => {
      sendRaw({method:"initialized", params:{}});
      status.status = "connected";
      delete status.error;
      if (info?.codexHome) home = resolve(info.codexHome);
      notifyStatus();
    });
    ready.catch(() => { if (child === proc) signalGroup(proc, "SIGTERM"); });
    execFile(bin, ["--version"], {...options, timeout:5000}, (error, stdout) => {
      if (error || child !== proc) return;
      status.cliVersion = stdout.match(/\d+\.\d+\.\d+(?:[-+][\w.+-]+)?/)?.[0] || "";
      if (status.status === "connected") notifyStatus();
    });
  }

  async function request(method, params = {}) {
    try { return await sendRequest(method, params); }
    catch (error) { throw createBridgeError(error); }
  }

  async function sendRequest(method, params) {
    if (closed) throw new Error("服务正在关闭");
    connect();
    if (!child) throw new Error(status.error);
    await ready;
    // Enforce read-only plans at the last boundary, also for queued turns.
    if (method === "turn/start" && params.collaborationMode?.mode === "plan") {
      params = {...params, permissions:null, approvalPolicy:"never", approvalsReviewer:null,
        sandboxPolicy:{type:"readOnly", networkAccess:false}};
    }
    const result = await call(method, method === "model/list" ? {limit:200} : params);
    if (method === "thread/list" && Array.isArray(result?.data)) {
      for (const thread of result.data) observeThread(thread, !params.archived);
    } else if (method === "thread/delete" || method === "thread/archive") {
      liveSessions.forgetThread(params.threadId);
    }
    return result;
  }

  async function close() {
    closed = true;
    clearTimeout(restart);
    if (!child) return;
    const stopped = new Promise(resolve => child.once("close", resolve));
    signalGroup(child, "SIGTERM");
    const timer = setTimeout(() => signalGroup(child, "SIGKILL"), 3500);
    await stopped;
    clearTimeout(timer);
  }

  // A subscribed, idle Codex thread still holds the CLI's exclusive writer.
  function releaseThread(threadId) {
    return call("thread/unsubscribe", {threadId});
  }

  async function latestVersion() {
    // 读取当前 App Server 使用的 Codex 主目录，不额外发起联网查询。
    const info = JSON.parse(await readFile(join(home, "version.json"), "utf8"));
    return info.latest_version;
  }

  return {
    status, connect, close, request, sendRaw, releaseThread, latestVersion, assertOrdinaryThread,
    async cliUpdate() {
      const current = status.cliVersion;
      if (!current) return null;
      try { return availableUpdate(current, await latestVersion()); }
      catch { return null; }
    },
    bridgeStatus() {
      const {cliVersion, error} = status;
      return {type:"bridge/status", status:status.status, cliVersion, canCheckVersion:true,
        ...(error && {error:bridgeErrorMessage(error), code:bridgeErrorCode(error)})};
    },
    live, group, generatedRoot, generatedImages, review, account, usageReader, threadTitles, sideChats,
  };
}
