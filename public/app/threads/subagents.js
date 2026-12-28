import { agentFetch } from "../connection/access.js";
import { subAgentActivity } from "../messages/surfaces.js";
import { icon as uiIcon } from "../ui/icons.js";
import { $, createButton, escapeHtml, setPanelCount, state } from "../ui/context.js";
import { setSidePanelOpen } from "../ui/panels.js";
import { openThread } from "./history.js";

// 索引独立于按页加载的消息。向前翻页时消息会临时切换到更早的一批。
let index = {};

export async function refreshSideTasks() {
  const threadId = state.active?.id;
  if (threadId !== index.threadId) {
    index.stream?.abort();
    index = {threadId};
    renderSideTasks();
  }
  if (!threadId || state.active.readOnly || index.loading || !state.connected || document.hidden ||
      $('#sidePanel').hidden || ($('#sidePanelLauncher').hidden && $('#sideTaskTab').parentElement.hidden)) return;
  const page = index = {...index, loading:true, stream:new AbortController()};
  if (!page.tasks) renderSideTasks();
  try {
    const response = await agentFetch('/api/side-tasks', {json:{threadId}, signal:page.stream.signal});
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.tasks)) throw new Error('无法读取子任务');
    page.tasks = new Map(data.tasks.map(task => [task.threadId, task]));
    page.error = '';
  } catch {
    page.tasks = null;
    page.error = '无法读取全部子任务，暂时只显示已加载的记录。';
  } finally {
    page.loading = false;
    if (page === index && threadId === state.active?.id) renderSideTasks();
  }
}

function sideTaskStatus(item, threadId) {
  const agent = item.agentsStates?.[threadId];
  if (agent?.status) return agent.status;
  if (item.type === 'subAgentActivity') return subAgentActivity(item.kind).status;
  return item.status === 'failed' ? 'errored' : item.status === 'completed' ? 'completed' : 'running'
}

export function updateSideTasks(item) {
  const sourceThreadId = state.active?.id;
  if (!sourceThreadId || (item.senderThreadId && item.senderThreadId !== sourceThreadId)) return;
  // 发送消息、等待等操作也可能指向同级代理。保留这些状态供索引匹配和失败回退，
  // 只有明确的创建事件才能直接补入列表。未确认时留空，避免翻页时覆盖更早的创建记录。
  if (item.type === 'collabAgentToolCall') {
    for (const threadId of item.receiverThreadIds || []) {
      if (!threadId) continue;
      const previous = state.sideTasks.get(threadId) || {};
      state.sideTasks.set(threadId, {
        ...previous,
        threadId, sourceThreadId,
        spawned: item.tool === 'spawnAgent' ? true : previous.spawned,
        prompt: item.prompt || previous.prompt || '',
        model: item.model || previous.model || '',
        reasoningEffort: item.reasoningEffort || previous.reasoningEffort || '',
        status: sideTaskStatus(item, threadId),
        message: item.agentsStates?.[threadId]?.message || previous.message || ''
      })
    }
  } else if (item.type === 'subAgentActivity' && item.agentThreadId) {
    const previous = state.sideTasks.get(item.agentThreadId) || {};
    state.sideTasks.set(item.agentThreadId, {
      ...previous,
      threadId: item.agentThreadId, sourceThreadId,
      spawned: item.kind === 'started' || item.kind === 'spawned' ? true : previous.spawned,
      agentPath: item.agentPath || previous.agentPath || '',
      status: sideTaskStatus(item, item.agentThreadId)
    })
  }
  renderSideTasks()
}

export function renderSideTasks() {
  const list = $('#sideTaskList');
  if (!list) return;
  const sourceThreadId = state.active?.id;
  const page = sourceThreadId && index.threadId === sourceThreadId ? index : {};
  const tasks = new Map(page.tasks);
  for (const [id, activity] of state.sideTasks) {
    if (!sourceThreadId || activity.sourceThreadId !== sourceThreadId || id === sourceThreadId || id === state.active.parentThreadId) continue;
    const task = tasks.get(id);
    if (!task && !activity.spawned && !page.error) continue;
    tasks.set(id, {
      ...activity,
      agentPath:activity.agentPath || task?.agentPath,
      model:activity.model || task?.model,
      prompt:activity.prompt || task?.prompt
    });
  }
  setPanelCount('side-task', tasks.size);
  const panel = $('#sideTaskPanel');
  if (panel.hidden || $('#sidePanel').hidden) return;
  panel.classList.toggle('partial', !page.tasks && !page.loading);
  const status = $('#sideTaskStatus');
  status.textContent = page.error || (!tasks.size && page.loading ? '正在读取子任务…' : '');
  const focused = list.contains(document.activeElement) && document.activeElement.dataset.threadId;
  list.replaceChildren();
  for (const task of tasks.values()) {
    const button = createButton('side-task-card');
    button.dataset.threadId = task.threadId;
    const status = task.status || 'running';
    const statusLabel = {
      running:'运行中', inProgress:'运行中', completed:'已完成', interrupted:'已中断',
      errored:'出错', failed:'失败', shutdown:'已关闭', pendingInit:'等待启动', notFound:'未找到',
      idle:'空闲', notLoaded:'未加载'
    }[status] || status;
    button.innerHTML = `${uiIcon('messageSquare')}<span class="side-task-copy"><strong>${escapeHtml(task.agentPath || task.model || '子任务')}</strong><small>${escapeHtml(task.message || task.prompt || task.threadId)}</small></span><span class="side-task-status ${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>`;
    button.onclick = async() => {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      const opened = await openThread(task.threadId, {
        id: task.threadId,
        name: task.agentPath || task.model || '子任务',
        preview: task.prompt || task.message || '',
        cwd: state.active?.cwd || state.config.defaultCwd,
        source: 'local',
        sideTask: true
      });
      if (opened && $('#sidePanel').getAttribute('aria-modal') === 'true') setSidePanelOpen(false);
      if (button.isConnected) {
        button.disabled = false;
        button.removeAttribute('aria-busy')
      }
    };
    list.append(button);
    if (focused === task.threadId) button.focus({preventScroll:true});
  }
  if (!tasks.size && !status.textContent) list.innerHTML = '<div class="side-task-empty">此对话启动的子任务会显示在这里。</div>';
}
