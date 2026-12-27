import { agentKey, apiPath, workspaceKey } from '../connection/access.js';
import { icon } from "../ui/icons.js";
import { agentMessageText } from "../../shared/messages.js";
import { patchAssistantMarkdown, renderItemImages } from "../messages/rendering.js";
import { $, element, state, toast } from "../ui/context.js";
import { createBufferedStorage } from "../ui/core.js";
import { setSidePanelOpen, setSidePanelView } from "../ui/panels.js";
import { createUserMessage } from "../messages/user-message.js";
import { showReplyVideos } from '../media/videos.js';
import { showReplyImages } from '../media/replies.js';

let current = null;
const storageKey = agentKey(workspaceKey('easy-baton-side-chat'));
const storage = createBufferedStorage(sessionStorage,
  () => toast('浏览器无法保存旁聊状态，刷新前请先复制重要内容。', 5200));

export function savedSideChat(threadId) {
  if (!threadId) return null;
  try {
    const saved = JSON.parse(storage.read(storageKey));
    if (saved?.threadId === threadId && typeof saved.draft === 'string' &&
        (saved.key === null || typeof saved.key === 'string')) return saved;
  } catch {}
  return null;
}

function saveSideChat() {
  if (!current) return;
  const {threadId, key, pending} = current;
  storage.write(storageKey, JSON.stringify({threadId, key, pending, draft:$('#sidePrompt').value}));
}

function createChat(key = null) {
  return {
    threadId:state.active.id, cwd:state.active.cwd, endpoint:apiPath('/api/side-chat'),
    key, opening:false, busy:false, stream:new AbortController()
  };
}

async function request(chat, action, extra = {}) {
  const response = await fetch(chat.endpoint, {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({action, threadId:chat.threadId, sessionId:chat.key, ...extra}),
    signal: action === 'send' || action === 'resume' ? chat.stream.signal : undefined,
    keepalive: action === 'close'
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || (response.status === 404 ? '请等待 WebUI 服务重启后再使用旁聊' : '旁聊连接失败'));
  }
  return response;
}

function showStatus(text, error = false) {
  const node = $('#sideChatStatus');
  node.textContent = text;
  node.classList.toggle('error', error);
}

function syncInput() {
  saveSideChat();
  const field = $('#sidePrompt'), button = $('#sideSend');
  field.style.height = 'auto';
  field.style.height = field.scrollHeight + 'px';
  button.disabled = !current || current.opening || (!current.busy && !field.value.trim());
  const label = current?.busy ? '停止旁聊回答' : '发送旁聊消息';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = icon(current?.busy ? 'square' : 'arrowUp');
}

export function restoreSideChat() {
  const saved = savedSideChat(state.active?.id);
  if (!saved || current) return false;
  const chat = createChat(saved.key);
  current = chat;
  if (typeof saved.pending?.text === 'string') chat.pending = saved.pending;
  $('#sidePrompt').value = saved.draft;
  $('#sideChatTab').hidden = false;
  if (chat.key) {
    chat.opening = true;
    showStatus('正在恢复旁聊…');
    void receiveAnswer(chat, 'resume');
  }
  syncInput();
  return true;
}

async function connectChat(chat) {
  chat.opening = true;
  syncInput();
  showStatus('正在带入主会话上下文…');
  try {
    const response = await request(chat, 'open', {model:state.selectedModel});
    chat.key = (await response.json()).sessionId;
    if (chat !== current) {
      void request(chat, 'close').catch(() => {});
      return;
    }
    showStatus('');
  } catch (error) {
    if (current === chat) showStatus(error.message, true);
  } finally {
    chat.opening = false;
    if (current === chat) syncInput();
  }
}

export function openSideChat(initial = '') {
  const threadId = state.active?.id;
  if (!threadId || !state.connected) {
    toast(threadId ? '正在连接，请稍后再试' : '请先打开已有会话，或发送第一条消息');
    return false;
  }
  const field = $('#sidePrompt');
  if (initial && (current?.busy || current?.opening || field.value.trim())) {
    toast('请先处理旁聊中的消息，主输入框已保留');
    return false;
  }
  setSidePanelOpen(true, false);
  setSidePanelView('side-chat', '旁聊');
  if (!current) current = createChat();
  if (initial) field.value = initial;
  const chat = current;
  syncInput();
  requestAnimationFrame(() => {
    if (current === chat && !$('#sideChatPanel').hidden) field.focus();
  });
  if (!chat.opening && !chat.key) {
    connectChat(chat).then(() => {
      if (initial && chat === current && chat.key && field.value === initial) sendMessage(chat);
    });
  } else if (initial) sendMessage(chat);
  return true;
}

function renderMessage(chat, messages, part) {
  const images = part.type === 'message' ? renderItemImages(part, {
    cwd:chat.cwd, threadId:chat.threadId, className:'message-image-grid structured-message-images'
  }) : '';
  const answer = part.type === 'message' ? agentMessageText(part) : part.text;
  if (!answer && !images) return;
  let message = messages.get(part.id);
  if (!message) {
    message = {node:element('div', 'message-text'), text:''};
    messages.set(part.id, message);
    $('#sideChatLog').append(message.node);
    if (chat.busy) showStatus('');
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

function renderHistory(chat, turn) {
  const log = $('#sideChatLog'), messages = new Map();
  log.append(createUserMessage(turn.text));
  for (const part of turn.messages) renderMessage(chat, messages, part);
  finishMessages(chat, messages);
  if (turn.error || !messages.size) log.append(element('div', 'side-chat-meta', turn.error || '未收到旁聊回答'));
}

async function* readParts(response) {
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
  throw new Error('旁聊连接已中断，请刷新页面接回回答');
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
  settlePending(chat, part.requestId);
  chat.opening = false;
  chat.busy = part.busy;
  showStatus(chat.busy ? '正在回答…' : '');
  syncInput();
}

async function receiveAnswer(chat, action) {
  const log = $('#sideChatLog'), field = $('#sidePrompt'), messages = new Map();
  let text = '', question;
  if (action === 'send') {
    text = chat.pending.text;
    question = createUserMessage(text);
    log.append(question);
    log.scrollTop = log.scrollHeight;
  }
  try {
    const response = await request(chat, action, action === 'send' ? chat.pending : {});
    if (chat !== current) return;
    if (action === 'send') {
      chat.pending = null;
      saveSideChat();
    }
    for await (const part of readParts(response)) {
      if (current !== chat) return;
      if (part.type === 'truncated') {
        log.append(element('div', 'side-chat-meta', '仅显示最近的旁聊消息'));
        continue;
      }
      if (part.type === 'history') {
        renderHistory(chat, part);
        continue;
      }
      if (part.type === 'resume') {
        resumeInput(chat, part);
        if (chat.busy) {
          text = part.text;
          question = createUserMessage(text);
          log.append(question);
        }
        log.scrollTop = log.scrollHeight;
        if (!chat.busy) return;
        continue;
      }
      if (part.type === 'error') throw new Error(part.message);
      const following = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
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
    // 浏览器可能在 pagehide 之前取消请求。断线无法证明服务端是否已经收到了问题。
    if (error instanceof TypeError || error.name === 'AbortError') {
      showStatus('旁聊连接已中断，请刷新页面确认发送结果', true);
      return;
    }
    if (chat.pending) {
      question?.remove();
      settlePending(chat);
    } else if (question && log.lastElementChild === question && !field.value) {
      question.remove();
      field.value = text;
    }
    showStatus(error.message, true);
  } finally {
    if (current === chat) {
      chat.opening = false;
      chat.busy = false;
      syncInput();
    }
  }
}

async function sendMessage(chat) {
  const field = $('#sidePrompt'), text = field.value.trim();
  if (!text || chat.opening || chat.busy) return;
  if (!chat.key) await connectChat(chat);
  if (chat !== current || !chat.key || field.value.trim() !== text) return;
  chat.busy = true;
  chat.pending = {requestId:crypto.getRandomValues(new Uint32Array(2)).join('-'), text};
  field.value = '';
  showStatus('正在回答…');
  syncInput();
  await receiveAnswer(chat, 'send');
}

export function closeSideChat() {
  if (!current) return;
  const chat = current;
  current = null;
  storage.write(storageKey, null);
  // 已发出的打开请求仍需等到拿到会话编号，才能在原入口关闭旁聊。
  chat.stream.abort();
  if (chat.key) void request(chat, 'close').catch(() => {});
  $('#sideChatLog').replaceChildren();
  $('#sidePrompt').value = '';
  $('#sideChatTab').hidden = true;
  showStatus('');
}

export function initSideChat() {
  // 交给刷新后的页面接管，旧页面迟到的回调不能覆盖它的草稿。
  addEventListener('pagehide', event => {
    if (!event.persisted) current = null;
  });
  $('#sideChatTab').addEventListener('click', () => openSideChat());
  const field = $('#sidePrompt');
  field.addEventListener('input', syncInput);
  field.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (current && !current.busy) sendMessage(current);
  });
  $('#sideChatForm').addEventListener('submit', async event => {
    event.preventDefault();
    const chat = current;
    if (!chat) return;
    if (!chat.busy) return sendMessage(chat);
    try {
      await request(chat, 'stop');
    } catch (error) {
      if (current === chat) showStatus(error.message, true);
    }
  });
}
