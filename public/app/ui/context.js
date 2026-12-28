import { agentStorage, config } from "../connection/access.js";
import { icon as uiIcon } from "./icons.js";
import { escapeHtml as html } from "../messages/markdown.js";
import { formatAge, uiError } from "./i18n.js";

export const $ = (s) => document.querySelector(s);
// 只清当前对话的显示记录。跨对话的队列、审批、未读状态和用量单独保留。
const conversationMaps = ['items', 'turns', 'activities', 'activityItems', 'sideTasks', 'dividers', 'requestCards', 'liveQuestions'];

export function clearConversationMaps() {
  for (const key of conversationMaps) state[key].clear();
}

export const state = {
  library: {pins: [], branches: [], templates: []},
  queues: new Map(),
  pendingApprovals: new Map(),
  unread: new Map(),
  imageViewerReturnFocus: null,
  historyScrollTop: 0,
  readingHistory: false,
  threadListSignature: '',
  events: null,
  threads: new Map(),
  active: null,
  models: [],
  threadModels: new Map(),
  modelWrites: new Map(),
  selectedModel: '',
  workspaceContext: null,
  projectless: false,
  planMode: agentStorage.getItem('webui-plan') === 'true',
  composerMentions: [],
  turnWindow: null,
  tokenUsage: new Map(),
  ...Object.fromEntries(conversationMaps.map(key => [key, new Map()])),
  changes: new Map(),
  turnDiffs: new Map(),
  activeReview: null,
  account: null,
  connected: false,
  recovering: false,
  turnRevision: 0,
  config
};

export const icons = {
  chevron: uiIcon('chevronRight', 'activity-chevron'),
  terminal: uiIcon('terminal'),
  file: uiIcon('file'),
  check: uiIcon('check'),
};

export function hasComposerInput() {
  return Boolean($('#prompt').value.trim()) ||
    state.composerMentions.some(item => item.source === 'skill' || item.source === 'attachment');
}

export function scrollBottom() {
  const threadId = state.active?.id;
  requestAnimationFrame(() => {
    if (threadId !== state.active?.id) return;
    const root = $('#conversation');
    if (!state.readingHistory) root.scrollTop = root.scrollHeight;
  });
}

export const escapeHtml = (value = '') => html(value);

export function setExpanded(button, panel, open) {
  panel.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
}

export function setPanelCount(kind, count) {
  for (const node of document.querySelectorAll(`[data-panel-count="${kind}"]`)) {
    node.textContent = count;
    node.hidden = !count;
  }
}

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createButton(className, text) {
  const node = element('button', className, text);
  node.type = 'button';
  return node;
}

// A save may finish after a different label has opened the same form.
export function editLabel(title, value, maxLength, save, label = '名称') {
  const dialog = $('#labelDialog'), form = $('#labelForm');
  const input = $('#labelInput'), error = $('#labelError'), button = form.querySelector('button');
  $('#labelTitle').textContent = title;
  input.setAttribute('aria-label', label);
  input.maxLength = maxLength;
  input.value = value;
  error.textContent = '';
  button.disabled = false;
  form.onsubmit = async function submit(event) {
    event.preventDefault();
    const current = () => dialog.open && form.onsubmit === submit;
    if (!current() || button.disabled) return;
    const name = input.value.trim();
    if (!name) { error.textContent = '请输入' + label; return input.focus(); }
    button.disabled = true;
    try {
      await save(name, current);
      if (current()) dialog.close();
    } catch (reason) { if (current()) error.textContent = reason.message; }
    finally { if (current()) button.disabled = false; }
  };
  dialog.onclose = () => {
    if (!dialog.open) form.onsubmit = dialog.onclose = null;
  };
  dialog.showModal();
  input.select();
}

export function toast(text, duration = 2200) {
  const e = $('#toast');
  e.textContent = uiError(text);
  e.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => e.classList.remove('show'), duration)
}

export { formatAge };
