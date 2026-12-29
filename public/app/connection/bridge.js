import { loadPermissionProfiles, receiveThreadPermission, receiveThreadPermissions } from "../composer/permissions.js";
import { agentFetch, apiPath, config, rpc } from './access.js';
import { groupPreferences, updateTeamWorkspaces } from '../workspace/team-groups.js';
import { captureDraft } from '../composer/drafts.js';
import { discardSentDrafts, renderQueue, syncCompactHint } from "../composer/queue.js";
import { beginPending, endPending } from "../ui/motion.js";
import { $, state, toast } from "../ui/context.js";
import { onNotification, onServerRequest, resolveServerRequest } from "./events.js";
import { receiveThreadModel, renderModels, syncModelLabel } from "../composer/models.js";
import { loadAccount } from "../ui/account.js";
import { invalidateArchiveCount, renderCliVersion } from "../ui/settings.js";
import {
  loadThreadSummaries,
  recoverActiveThread,
  scheduleThreadListRefresh,
  syncComposerSubmitState,
  syncTurnWorkingIndicator
} from "./sync.js";
import { receiveWorkspaceVisibility, refreshSidebarActivity, renderThreads, restoreLastThread } from "../threads/list.js";
import { finishConversationRead } from "../threads/history.js";

let retryTimer;

export function disconnect() {
  clearTimeout(retryTimer);
  finishConversationRead();
  state.events?.close();
  state.events = null;
  state.connected = false;
  $('#connectionNotice').hidden = true;
  state.pendingApprovals.clear();
}

function connectionLost() {
  if (!state.events) return;
  finishConversationRead();
  state.connected = false;
  const message = navigator.onLine ? '连接中断，正在重连' : '网络已断开，可继续写草稿';
  $('#connectionMessage').textContent = message;
  $('#connectionNotice').hidden = false;
  $('#retryConnection').disabled = false;
  setStatus('error', message);
  syncComposerSubmitState();
  syncTurnWorkingIndicator();
}

export function connect() {
  clearTimeout(retryTimer);
  if (state.events) finishConversationRead();
  state.events?.close();
  const events = new EventSource(apiPath('/api/events'));
  state.events = events;
  events.onopen = () => {
    if (events !== state.events) return;
    $('#connectionNotice').hidden = true;
  };
  events.onmessage = event => {
    if (events === state.events) handle(JSON.parse(event.data));
  };
  events.onerror = () => {
    if (events !== state.events) return;
    connectionLost();
    // Network errors retry automatically. A rejected HTTP response closes the stream.
    if (events.readyState === EventSource.CLOSED) {
      retryTimer = setTimeout(async () => {
        try {
          const response = await agentFetch('/api/auth/status', {cache:'no-store'});
          const status = await response.json();
          if (events === state.events && !status.authenticated) return location.reload();
        } catch {}
        if (events === state.events) connect();
      }, 2500);
    }
  };
}

// After a sleep or a change of network the old socket can still appear open.
// Re-subscribe to the queues and approvals before allowing another send.
export function reconnect() {
  if (!state.events) return;
  state.connected = false;
  if ($('#connectionNotice').hidden) setStatus('connecting', '正在连接 Codex');
  else {
    $('#connectionMessage').textContent = '正在重新连接…';
    $('#retryConnection').disabled = true;
  }
  syncComposerSubmitState();
  syncTurnWorkingIndicator();
  connect();
}

window.addEventListener('online', reconnect);
window.addEventListener('offline', connectionLost);
$('#retryConnection').onclick = reconnect;

function reconcileApprovals(requests) {
  const current = new Set(requests.map(req => req.id));
  for (const id of state.pendingApprovals.keys()) {
    if (!current.has(id)) resolveServerRequest(id);
  }
  for (const req of requests) onServerRequest(req);
}

function handle(message) {
  if (message.type === 'host/workspaces') return updateTeamWorkspaces(message);
  if (message.type === 'host/signedOut') {
    if (config.team) captureDraft();
    disconnect();
    if (!message.disabled) return location.reload();
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
    $('#app').inert = true;
    $('#teamNotice').textContent = '管理员已关闭团队访问。重新开放后请刷新页面。';
    $('#teamNotice').hidden = false;
    return;
  }
  if (message.type === 'host/unreads') {
    state.unread = new Map(message.entries);
    if (state.threads.size) renderThreads();
    return;
  }
  if (message.type === 'host/unread') {
    const {threadId, unreadId} = message;
    if (unreadId) state.unread.set(threadId, unreadId);
    else state.unread.delete(threadId);
    refreshSidebarActivity(threadId);
    return;
  }
  if (message.type === 'host/queues') {
    state.queues = new Map(message.queues.filter(row => row.items.length || row.compacting)
      .map(row => [row.threadId, row]));
    discardSentDrafts();
    renderQueue();
    return;
  }
  if (message.type === 'host/queue') {
    const queue = message.queue;
    if (queue.items.length || queue.compacting) state.queues.set(queue.threadId, queue);
    else state.queues.delete(queue.threadId);
    discardSentDrafts();
    if (queue.threadId === state.active?.id) renderQueue();
    return;
  }
  if (message.type === 'host/threadModel') return receiveThreadModel(message.threadId, message.preference);
  if (message.type === 'host/threadPermission') return receiveThreadPermission(message.threadId, message.preference);
  if (message.type === 'host/library') {
    const {threadModels, threadPermissions, ...library} = message;
    state.library = library;
    if (config.team) groupPreferences.sync(config, library);
    if (threadPermissions) receiveThreadPermissions(threadPermissions);
    receiveWorkspaceVisibility(library.workspaceVisibility, Boolean(threadModels));
    if (threadModels) {
      state.threadModels = new Map(Object.entries(threadModels));
      if (state.models.length) renderModels();
    }
    renderThreads();
    document.dispatchEvent(new Event('librarychange'));
    return;
  }
  if (message.type === 'bridge/status') {
    renderCliVersion(message);
    if (message.status === 'disconnected') {
      reconcileApprovals([]);
      if (message.error) toast(message.error, 5000);
    }
    if (message.status === 'connected') {
      const shouldLoad = !state.connected;
      state.connected = true;
      setStatus('connected', 'Codex 已连接');
      if (shouldLoad) {
        syncTurnWorkingIndicator();
        recoverActiveThread();
        loadInitial();
      }
    }
    else {
      state.connected = false;
      setStatus('connecting', message.error || '正在连接 Codex');
      syncTurnWorkingIndicator()
    }
    syncComposerSubmitState();
    return;
  }
  if (message.type === 'bridge/approvals') reconcileApprovals(message.requests);
  if (message.type === 'agent/notification') onNotification(message.payload.method, message.payload.params || {});
  if (message.type === 'agent/request') onServerRequest(message.payload);
}

export function setStatus(kind, text) {
  syncCompactHint();
  const hint = $('#bridgeStatus');
  hint.dataset.status = kind;
  if (kind === 'connecting') {
    if (hint.getAttribute('aria-busy') !== 'true') beginPending(hint);
  } else endPending(hint);
  hint.textContent = kind === 'connected' ? '' : text || kind;
  $('#statusDot').className = 'status-dot'+(kind === 'connected' ? ' connected' : kind === 'error' ? ' error' : '');
  $('#statusText').textContent = text || kind;
}

async function loadInitial() {
  const events = state.events;
  invalidateArchiveCount();
  loadAccount();
  const permissions = loadPermissionProfiles({refresh: true});
  const restore = restoreLastThread();
  const list = $('#threadList'), modelButton = $('#modelButton');
  const finishList = beginPending(list), finishModels = beginPending(modelButton);
  if (!state.models.length) $('#modelLabel').textContent = '正在加载模型…';
  try {
    await Promise.all([
      restore,
      loadThreadSummaries().then(() => {
        if (events === state.events) scheduleThreadListRefresh();
      }).catch (error => {
        if (events !== state.events) return;
        const placeholder = list.querySelector('.startup-pending');
        if (placeholder) {
          placeholder.classList.remove('startup-pending');
          placeholder.textContent = '无法加载对话列表'
        }
        throw error;
      }).finally(finishList),
      rpc('model/list').then(result => {
        if (events !== state.events) return;
        state.models = Array.isArray(result.data) ? result.data : [];
        renderModels();
      }).finally(() => {
        finishModels();
        if (!state.models.length) syncModelLabel()
      }),
      permissions
    ]);
  } catch (e) {
    if (events === state.events) toast(e.message);
  }
}
