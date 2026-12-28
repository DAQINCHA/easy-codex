import { agentFetch, workspaceKey } from '../connection/access.js';
import { icon } from "../ui/icons.js";
import { agentMessageText } from "../../shared/messages.js";
import { patchAssistantMarkdown, renderItemImages } from "../messages/rendering.js";
import { $, createButton, element, setPanelCount, state, toast } from "../ui/context.js";
import { createBufferedStorage, isNearBottom } from "../ui/core.js";
import { setSidePanelView } from "../ui/panels.js";
import { createUserMessage } from "../messages/user-message.js";
import { showReplyVideos } from '../media/videos.js';
import { showReplyImages } from '../media/replies.js';

// 记录留在 Codex。当前标签页只记住选中的旁聊、各自的草稿和待确认的发送。
let current = null;
const storageKey = workspaceKey('easy-baton-side-chat');
const storage = createBufferedStorage(sessionStorage,
  () => toast('浏览器无法保存旁聊状态，刷新前请先复制重要内容。', 5200));
const draftKey = (threadId, key) => storageKey + ':' + threadId + ':' + (key || 'new');

function readSaved(key) {
  try { return JSON.parse(storage.read(key)); } catch { return null; }
}

export function savedSideChat(threadId) {
  const saved = readSaved(storageKey);
  return threadId && saved?.threadId === threadId ? saved : null;
}

function saveDraft() {
  if (!current) return;
  const {threadId, key, pending} = current, draft = $('#sidePrompt').value;
  storage.write(draftKey(threadId, key), draft || pending ? JSON.stringify({draft, pending}) : null);
}

function rememberSelection(threadId, key) {
  storage.write(storageKey, JSON.stringify({threadId, key}));
}

async function request(chat, action, extra = {}) {
  const response = await agentFetch('/api/side-chat', {
    json:{action, threadId:chat.threadId, sessionId:chat.key, ...extra},
    signal:chat.stream?.signal
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || (response.status === 404 ? '请等待 WebUI 服务重启后再使用旁聊' : '旁聊连接失败'));
  }
  return response;
}

let directory = {};
function renderDirectory() {
  const {threadId, chats = [], unsupported, error, loading} = directory;
  const list = $('#sideChatList'), status = $('#sideChatListStatus');
  const active = list.contains(document.activeElement) && document.activeElement.dataset.chatId;
  const savedDraft = threadId && storage.read(draftKey(threadId));
  $('#sideChatNew').disabled = !threadId || (!savedDraft && (!!unsupported || (!directory.chats && !!loading)));
  $('#sideChatNew').lastChild.textContent = savedDraft ? '继续编辑新旁聊草稿' : '新建旁聊';
  $('#sideChatRefresh').disabled = !threadId || !!loading || !!state.active?.readOnly;
  status.classList.toggle('error', !!error);
  status.textContent = error || unsupported || (!threadId ? '打开对话后，可以在这里查看旁聊。'
    : !chats.length ? loading ? '正在读取旁聊…' : '当前对话还没有旁聊。' : '');
  setPanelCount('side-chat', chats.length);
  list.replaceChildren();
  for (const {id, title, busy} of chats) {
    const button = createButton('side-chat-row');
    button.dataset.chatId = id;
    button.title = title || '未命名旁聊';
    button.innerHTML = icon('sideChat');
    const draft = storage.read(draftKey(threadId, id));
    button.append(element('span', '', button.title), element('small', busy ? 'running' : '', busy ? '回答中' : draft ? '草稿' : '空闲'));
    button.onclick = () => enterChat(id);
    list.append(button);
    if (active === id) button.focus({preventScroll:true});
  }
  if (current && current.threadId === threadId) {
    if (current.key) $('#sideChatTitle').textContent = chats.find(row => row.id === current.key)?.title || '旁聊';
    if (unsupported) showStatus(unsupported, true);
    syncInput();
  }
}

export async function refreshSideChats(force = false) {
  const threadId = state.active?.id;
  if (directory.threadId !== threadId) {
    directory.stream?.abort();
    directory = {threadId, unsupported:state.active?.readOnly ? '团队子任务仅供查看。' : ''};
    renderDirectory();
  }
  if (!threadId || state.active.readOnly || !state.connected || document.hidden || $('#sidePanel').hidden ||
      ($('#sidePanelLauncher').hidden && $('#sideChatTab').parentElement.hidden)) return;
  if (directory.loading && !force) return;
  directory.stream?.abort();
  const page = directory = {...directory, loading:true, error:'', stream:new AbortController()};
  $('#sideChatRefresh').disabled = true;
  if (!page.chats) renderDirectory();
  try {
    const response = await request(page, 'list');
    const {chats, unsupported} = await response.json();
    if (page !== directory || state.active?.id !== threadId) return;
    if (!unsupported && current?.key && !current.opening && !current.busy && !current.archiving && !current.failed) {
      const row = chats.find(item => item.id === current.key);
      const previous = page.chats?.find(item => item.id === current.key);
      if (row?.busy) {
        current.remote = true;
        showStatus('其他窗口正在回答。', false, true);
      } else if (row && (current.remote || (!force && row.updatedAt > previous?.updatedAt))) {
        current.remote = false;
        showStatus('旁聊有更新。', false, true);
      } else if (!row && previous) {
        current.failed = true;
        showStatus('这条旁聊已不在列表中，请返回列表。', true);
      }
    }
    page.chats = chats;
    page.unsupported = unsupported;
  } catch (error) {
    page.error = error.message;
  } finally {
    page.loading = false;
    if (page === directory && state.active?.id === threadId) renderDirectory();
  }
}

function showStatus(text, error = false, reload = false) {
  const node = $('#sideChatStatus');
  node.textContent = text;
  node.classList.toggle('error', error);
  $('#sideChatReload').hidden = !reload;
}

function syncInput() {
  if (!current) return;
  const field = $('#sidePrompt'), button = $('#sideSend');
  field.readOnly = !!current.archiving || (current.opening && !current.key);
  if (field.clientWidth) {
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 'px';
  }
  const blocked = !state.connected || current.opening || current.archiving || current.failed ||
    current.pending || current.remote || directory.unsupported;
  const canStop = current.busy && !current.pending;
  button.disabled = !!blocked || (!canStop && !field.value.trim());
  const label = canStop ? '停止旁聊回答' : '发送旁聊消息';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = icon(canStop ? 'square' : 'arrowUp');
  $('#sideChatArchive').hidden = !current.key;
  $('#sideChatArchive').disabled = current.busy || !!blocked;
  $('#sideChatBack').disabled = (current.opening && !current.key) || !!current.archiving;
}

function enterChat(key, initial = '', restore = false) {
  if (!state.active?.id || state.active.id !== directory.threadId) return;
  leaveChat();
  const {id:threadId, cwd} = state.active;
  const chat = current = {threadId, cwd, key, opening:!!key, busy:false, stream:new AbortController(), seen:new Set()};
  const saved = readSaved(draftKey(threadId, key));
  if (typeof saved?.pending?.text === 'string') chat.pending = saved.pending;
  const field = $('#sidePrompt');
  field.value = initial || saved?.draft || '';
  rememberSelection(threadId, key);
  $('#sideChatChooser').hidden = true;
  $('#sideChatDetail').hidden = false;
  $('#sideChatTitle').textContent = key ? directory.chats?.find(row => row.id === key)?.title || '旁聊' : '新旁聊';
  if (key) {
    showStatus('正在读取旁聊…');
    void receiveAnswer(chat, 'resume');
  } else if (directory.unsupported) showStatus(directory.unsupported, true);
  syncInput();
  if (!restore) requestAnimationFrame(() => {
    if (current === chat && !$('#sideChatPanel').hidden) (key ? $('#sideChatBack') : field).focus({preventScroll:true});
  });
  if (initial) {
    saveDraft();
    void sendMessage(chat);
  }
}

export function restoreSideChat() {
  const saved = savedSideChat(state.active?.id);
  if (!saved || current) return false;
  if (saved.key === null || typeof saved.key === 'string') enterChat(saved.key, '', true);
  return true;
}

export function openSideChatList() {
  const key = current?.key;
  if (current) {
    directory.stream?.abort();
    directory.loading = false;
  }
  leaveChat();
  rememberSelection(state.active?.id);
  setSidePanelView('side-chat');
  renderDirectory();
  const row = [...$('#sideChatList').children].find(node => key && node.dataset.chatId === key);
  (row || ($('#sideChatNew').disabled ? $('#sideChatTab') : $('#sideChatNew'))).focus({preventScroll:true});
}

// /side 问题单独开一条，保留其他旁聊的输入。没有问题时可继续当前旁聊。
export function openSideChat(initial = '') {
  const threadId = state.active?.id;
  if (!threadId || !state.connected) {
    toast(threadId ? '正在连接，请稍后再试' : '请先打开已有会话，或发送第一条消息');
    return false;
  }
  if (initial && storage.read(draftKey(threadId))) {
    toast('新旁聊中还有草稿，请先处理。主输入框已保留。');
    return false;
  }
  if (directory.threadId === threadId && directory.unsupported) {
    toast(directory.unsupported);
    return false;
  }
  setSidePanelView('side-chat');
  if (!initial && current) $('#sidePrompt').focus();
  else enterChat(null, initial);
  return true;
}

function renderMessage(chat, messages, part, log = $('#sideChatLog')) {
  const images = part.type === 'message' ? renderItemImages(part, {
    cwd:chat.cwd, threadId:chat.threadId, className:'message-image-grid structured-message-images'
  }) : '';
  const answer = part.type === 'message' ? agentMessageText(part) : part.text;
  if (!answer && !images) return;
  let message = messages.get(part.id);
  if (!message) {
    message = {node:element('div', 'message-text'), text:''};
    messages.set(part.id, message);
    log.append(message.node);
    if (chat.busy && log === $('#sideChatLog')) showStatus('');
  }
  message.text = part.type === 'delta' ? message.text + answer : answer || message.text;
  message.images = images;
  patchAssistantMarkdown(message.node, message.text, chat.cwd, chat.threadId);
}

function finishMessages(chat, messages) {
  for (const message of messages.values()) {
    if (message.images) message.node.insertAdjacentHTML('beforeend', message.images);
    showReplyImages(message.node, message.text, chat.cwd, chat.threadId);
    void showReplyVideos(message.node, message.text, chat.cwd);
  }
}

function renderHistory(chat, turn, log) {
  // 同一轮可能有多条临时补充的问题。
  const id = turn.itemId && turn.turnId + ':' + turn.itemId;
  if (id && chat.seen.has(id)) return;
  if (id) chat.seen.add(id);
  const messages = new Map();
  log.append(createUserMessage(turn.text));
  for (const part of turn.messages) renderMessage(chat, messages, part, log);
  finishMessages(chat, messages);
  if (turn.error) log.append(element('div', 'side-chat-meta', turn.error));
}

function addHistoryButton(chat, cursor) {
  if (!cursor) return;
  const log = $('#sideChatLog'), more = createButton('load-older', '加载更早的旁聊消息');
  log.prepend(more);
  more.onclick = async () => {
    more.disabled = true;
    more.textContent = '正在加载…';
    try {
      const response = await request(chat, 'history', {cursor});
      const page = await response.json();
      if (current !== chat) return;
      if (page.nextCursor === cursor) throw new Error('旁聊历史页无效');
      const fragment = document.createDocumentFragment();
      for (const turn of page.turns) renderHistory(chat, turn, fragment);
      const anchor = more.nextElementSibling, y = anchor?.getBoundingClientRect().top;
      more.after(fragment);
      cursor = page.nextCursor;
      if (!cursor) more.remove();
      else more.textContent = '加载更早的旁聊消息';
      if (anchor) log.scrollTop += anchor.getBoundingClientRect().top - y;
    } catch {
      more.textContent = '加载失败，点击重试';
    } finally {
      more.disabled = false;
    }
  };
}

async function* readParts(response) {
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
  throw new TypeError('旁聊连接已中断');
}

function settlePending(chat, requestId) {
  // 刷新可能早于发送确认。未送达的问题退回草稿，绝不自动重发。
  const field = $('#sidePrompt');
  if (chat.pending && chat.pending.requestId !== requestId) {
    field.value = [chat.pending.text, field.value].filter(Boolean).join('\n');
  }
  chat.pending = null;
}

function resumeInput(chat, part) {
  const unconfirmed = chat.pending && chat.pending.requestId !== part.requestId;
  settlePending(chat, part.requestId);
  chat.opening = false;
  chat.busy = part.busy;
  saveDraft();
  addHistoryButton(chat, part.nextCursor);
  showStatus(chat.busy ? '正在回答…' : unconfirmed ? '上次提问未确认，已放回草稿，请先核对记录。' : '');
  if (!chat.busy && directory.chats?.find(row => row.id === chat.key)?.busy) {
    chat.remote = true;
    showStatus('其他窗口正在回答。', false, true);
    void refreshSideChats(true);
  }
  syncInput();
}

async function receiveAnswer(chat, action) {
  const log = $('#sideChatLog'), messages = new Map();
  let question;
  if (action === 'send') {
    question = createUserMessage(chat.pending.text);
    log.append(question);
    log.scrollTop = log.scrollHeight;
  }
  try {
    const response = await request(chat, action, action === 'send' ? chat.pending : {});
    if (chat !== current) return;
    if (action === 'send') {
      chat.pending = null;
      saveDraft();
      syncInput();
      void refreshSideChats(true);
    }
    for await (const part of readParts(response)) {
      if (current !== chat) return;
      if (part.type === 'history') {
        renderHistory(chat, part, log);
        continue;
      }
      if (part.type === 'resume') {
        resumeInput(chat, part);
        if (chat.busy) log.append(createUserMessage(part.text));
        log.scrollTop = log.scrollHeight;
        if (!chat.busy) return;
        continue;
      }
      if (part.type === 'error') throw new Error(part.message);
      const following = isNearBottom(log, {threshold:60});
      if (part.type === 'done') {
        if (!messages.size) throw new Error('未收到旁聊回答');
        finishMessages(chat, messages);
        if (following) log.scrollTop = log.scrollHeight;
        return;
      }
      renderMessage(chat, messages, part);
      if (following) log.scrollTop = log.scrollHeight;
    }
  } catch (error) {
    if (current !== chat) return;
    chat.failed = chat.opening;
    // 浏览器可能在 pagehide 之前取消请求。断线无法证明服务端是否已经收到了问题。
    if (error instanceof TypeError || error.name === 'AbortError') {
      chat.failed = true;
      showStatus('连接中断，请重新读取并核对发送结果。', true, true);
      return;
    }
    if (chat.pending) {
      question?.remove();
      settlePending(chat);
    }
    showStatus(error.message, true, true);
  } finally {
    if (current === chat) {
      const update = chat.busy;
      chat.opening = chat.busy = false;
      saveDraft();
      syncInput();
      if (update) void refreshSideChats(true);
    }
  }
}

async function sendMessage(chat) {
  const field = $('#sidePrompt'), text = field.value.trim();
  if (!text || !state.connected || chat.busy || $('#sideSend').disabled) return;
  if (!chat.key) {
    chat.opening = true;
    syncInput();
    showStatus('正在带入主对话上下文…');
    try {
      const response = await request(chat, 'open', {model:state.selectedModel});
      const {sessionId} = await response.json();
      if (current !== chat) return;
      chat.key = sessionId;
      rememberSelection(chat.threadId, sessionId);
      saveDraft();
      storage.write(draftKey(chat.threadId), null);
      showStatus('');
    } catch (error) {
      if (current === chat) showStatus(error.message, true);
      return;
    } finally {
      chat.opening = false;
      if (current === chat) syncInput();
    }
  }
  if (chat !== current || !chat.key || field.value.trim() !== text) return;
  chat.busy = true;
  chat.pending = {requestId:crypto.getRandomValues(new Uint32Array(2)).join('-'), text};
  field.value = '';
  showStatus('正在回答…');
  saveDraft();
  syncInput();
  await receiveAnswer(chat, 'send');
}

function leaveChat() {
  // 离开只断开这个页面的读取。已送达的提问仍可从旁聊列表接回。
  current?.stream.abort();
  current = null;
  $('#sideChatLog').replaceChildren();
  $('#sidePrompt').value = '';
  $('#sideChatChooser').hidden = false;
  $('#sideChatDetail').hidden = true;
  showStatus('');
}

export function closeSideChat() {
  storage.write(storageKey, null);
  leaveChat();
}

async function archiveChat() {
  const chat = current;
  if (!chat?.key || $('#sideChatArchive').disabled) return;
  const warning = $('#sidePrompt').value ? '未发送的草稿会一起移除。' : '';
  if (!confirm('归档这条旁聊？网页和终端的旁聊列表都会移除它。' + warning)) return;
  chat.archiving = true;
  syncInput();
  try {
    await request(chat, 'archive');
    if (chat !== current) return;
    storage.write(draftKey(chat.threadId, chat.key), null);
    directory.chats = directory.chats?.filter(row => row.id !== chat.key);
    openSideChatList();
  } catch (error) {
    if (current === chat) showStatus(error.message, true);
  } finally {
    chat.archiving = false;
    if (current === chat) syncInput();
  }
}

export function initSideChat() {
  // 旧版临时会话没有原生编号，只保留尚未确认的问题和草稿。
  const legacy = readSaved(storageKey);
  if (legacy?.threadId && typeof legacy.draft === 'string') {
    const draft = [legacy.pending?.text, legacy.draft].filter(Boolean).join('\n');
    if (draft) storage.write(draftKey(legacy.threadId), JSON.stringify({draft}));
    rememberSelection(legacy.threadId, null);
  }
  addEventListener('pagehide', event => {
    if (!event.persisted) current = null;
  });
  $('#sideChatNew').onclick = () => enterChat(null);
  $('#sideChatRefresh').onclick = () => refreshSideChats(true);
  $('#sideChatReload').onclick = () => {
    if (current?.key && !current.busy && !current.opening && !current.archiving) enterChat(current.key);
  };
  $('#sideChatBack').onclick = openSideChatList;
  $('#sideChatArchive').onclick = archiveChat;
  const field = $('#sidePrompt');
  field.addEventListener('input', () => {
    saveDraft();
    syncInput();
  });
  field.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (current && !current.busy) sendMessage(current);
  });
  $('#sideChatForm').addEventListener('submit', async event => {
    event.preventDefault();
    const chat = current;
    if (!chat || $('#sideSend').disabled) return;
    if (!chat.busy) return sendMessage(chat);
    try {
      await request(chat, 'stop');
    } catch (error) {
      if (current === chat) showStatus(error.message, true);
    }
  });
}
