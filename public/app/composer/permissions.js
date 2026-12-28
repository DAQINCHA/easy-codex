import { rpc, tabSelection } from "../connection/access.js";
import { icon, iconSvg } from "../ui/icons.js";
import { createLatestRequestGate } from "../ui/core.js";
import { $, createButton, escapeHtml, setExpanded, state, toast } from "../ui/context.js";
import { rememberedThreadId } from "../threads/list.js";
import { closeModelMenu } from "./models.js";
import { renderQueue } from "./queue.js";
import { submitting } from "./input.js";

const permissionProfileRequestGate = createLatestRequestGate();
const profilePrefix = 'profile:';
const initial = {mode:'default', revision:0};
const permissions = new Map(), saving = new Set();
const currentId = () => state.active?.id ?? rememberedThreadId;
let draftPermission = initial, confirmation, permissionProfilesCwd, profiles;

export function initPermissions() {
  $('#modeButton').addEventListener('click', togglePermissionMenu);
  $('#confirmFullAccess').addEventListener('click', () => {
    $('#fullAccessDialog').close();
    if (confirmation?.id !== currentId() || confirmation?.revision !== currentThreadPermission().revision) {
      return toast('会话或权限已变化，请重新选择');
    }
    confirmation = null;
    return setPermissionMode('full-access');
  });
}

// 未发送的新对话仅保留本页选择。已有会话只使用服务器确认的权限。
export function resetDraftPermission() {
  draftPermission = initial;
  confirmation = null;
  if ($('#fullAccessDialog').open) $('#fullAccessDialog').close();
  closePermissionMenu();
  syncPermissionControl();
}

export function currentThreadPermission() {
  const id = currentId();
  return id ? permissions.get(id) ?? initial : draftPermission;
}

export function receiveThreadPermission(threadId, preference) {
  if (!threadId || preference === undefined) return;
  const saved = permissions.get(threadId);
  // null 表示已删除。迟到的保存结果、历史和重连快照都不能恢复旧值。
  if (saved === null || (preference && saved?.revision >= preference.revision)) return;
  permissions.set(threadId, preference);
  if (threadId !== currentId()) return;
  syncPermissionControl();
  if (state.queues.get(threadId)?.items.length) renderQueue();
}

export function receiveThreadPermissions(entries) {
  // 断线期间可能已删除会话。完整快照中缺少的记录不能继续显示旧高权限。
  for (const [id, saved] of permissions) {
    if (saved && !Object.hasOwn(entries, id)) permissions.delete(id);
  }
  for (const [id, permission] of Object.entries(entries)) receiveThreadPermission(id, permission);
  syncPermissionControl();
  if (state.queues.get(currentId())?.items.length) renderQueue();
}

export async function refreshThreadPermission(threadId) {
  const preference = await rpc('host/library', {action:'permission/read', threadId}).catch(() => undefined);
  receiveThreadPermission(threadId, preference);
}

const builtins = new Map([
  ['default', {
    label: '请求审批',
    description: '编辑工作区外的文件或使用互联网前始终请求许可',
    icon: 'shield'
  }],
  ['guardian-approvals', {
    label: '代我审批',
    description: '仅在检测到可能不安全的操作时请求许可',
    icon: 'shieldCheck'
  }],
  ['full-access', {
    label: '完全访问权限',
    description: '可联网，并访问运行 Codex 的电脑上的任意文件',
    icon: 'terminal'
  }],
]);

export function permissionLabel(mode) {
  return builtins.get(mode)?.label || mode.slice(profilePrefix.length);
}

function permissionProfileCwd() {
  if (state.projectless) return state.active?.cwd || state.config.home;
  const path = state.active?.cwd || state.workspaceContext?.cwd || tabSelection.getItem('easy-baton-project') || state.config.defaultCwd || null;
  return typeof path === 'string' && path.startsWith('~') ? state.config.home+path.slice(1) : path
}

function availableOption(mode) {
  if (mode === 'guardian-approvals' && state.account?.type !== 'chatgpt') return;
  const option = builtins.get(mode) || profiles?.get(mode);
  return option?.allowed === false ? undefined : option;
}

function waitingForPermission(mode) {
  if (mode === 'guardian-approvals') return !state.account;
  return !state.config.team && mode.startsWith(profilePrefix) && !profiles;
}

export function permissionBlockReason(expected) {
  const id = currentId(), {mode, revision} = currentThreadPermission();
  if (permissions.get(id) === null) return '会话已删除，请重新选择';
  if (saving.has(id)) return '正在同步权限，请稍后发送';
  if (expected && (expected.mode !== mode || expected.revision !== revision)) return '会话权限已变化，请确认后重试';
  if (state.planMode) return '';
  if (waitingForPermission(mode)) return '尚未读取已选权限，请打开权限菜单重试或重新选择';
  if (!availableOption(mode)) return '当前账号或工作区无法使用会话保存的权限，请重新选择';
  return '';
}

export async function loadPermissionProfiles({refresh = false} = {}) {
  if (!state.connected || state.config.team) return;
  const cwd = permissionProfileCwd();
  if (!refresh && cwd === permissionProfilesCwd) return;
  permissionProfilesCwd = cwd;
  profiles = null;
  syncPermissionControl();
  const requestId = permissionProfileRequestGate.next();
  const result = await rpc('permissionProfile/list', {cwd, limit:100}).catch(() => null);
  if (!permissionProfileRequestGate.isCurrent(requestId)) return;
  if (!Array.isArray(result?.data)) {
    permissionProfilesCwd = undefined;
    return;
  }
  profiles = new Map();
  const seen = new Set([...builtins.keys(), 'custom']);
  for (const profile of result.data) {
    if (typeof profile?.id !== 'string') continue;
    const id = profile.id.trim(), key = id.toLocaleLowerCase();
    if (!id || id.startsWith(':') || seen.has(key)) continue;
    seen.add(key);
    const description = typeof profile.description === 'string' && profile.description || '自定义权限配置';
    profiles.set(profilePrefix + id, {label:id, icon:'file', allowed:profile.allowed !== false, description});
  }
  syncPermissionControl();
}

function renderPermissionMenu(permissionMode) {
  const list = $('#permissionOptions');
  if (!list) return;
  list.replaceChildren();
  for (const [mode, option] of [...builtins, ...(profiles || [])]) {
    if (mode === 'guardian-approvals' && !availableOption(mode)) continue;
    const checked = mode === permissionMode, button = createButton('permission-option');
    button.dataset.permissionMode = mode;
    button.role = 'menuitemradio';
    button.disabled = option.allowed === false;
    button.setAttribute('aria-checked', String(checked));
    const description = option.allowed === false ? '受管理设置限制，无法使用' : option.description;
    button.innerHTML = `<span class="permission-option-icon">${icon(option.icon)}</span><span class="permission-option-copy"><strong>${escapeHtml(option.label)}</strong><small>${escapeHtml(description)}</small></span><span class="permission-option-check">${checked ? icon('check') : ''}</span>`;
    button.onclick = () => choosePermissionMode(mode);
    list.append(button)
  }
}

export function syncPermissionAvailability() {
  const id = currentId(), button = $('#modeButton');
  button.disabled = saving.has(id) || permissions.get(id) === null || !!state.active?.readOnly ||
    !!(id && (!state.active || !state.connected || state.recovering));
  if (button.disabled && !$('#permissionMenu').hidden) closePermissionMenu();
}

export function syncPermissionControl() {
  const id = currentId(), {mode:permissionMode} = currentThreadPermission();
  const mode = state.planMode ? 'plan' : permissionMode;
  const current = state.planMode ? {icon:'list', label:'计划模式'}
    : waitingForPermission(mode) ? {icon:'file', label:'等待读取权限'}
    : availableOption(mode) || {icon:'triangleAlert', label:'权限不可用'};
  const button = $('#modeButton');
  syncPermissionAvailability();
  button.title = saving.has(id) ? '正在同步权限' : '更改权限，当前为' + current.label;
  button.setAttribute('aria-label', button.title);
  button.dataset.permissionMode = mode;
  $('#modeIcon').innerHTML = iconSvg(current.icon);
  button.querySelector('.control-label').textContent = current.label;
  button.classList.toggle('active', mode !== 'default');
  renderPermissionMenu(permissionMode)
}

async function setPermissionMode(mode) {
  const selected = availableOption(mode);
  if (!selected || $('#modeButton').disabled) return;
  if (submitting) return toast('请等消息提交完成后再修改权限');
  const threadId = currentId(), previous = currentThreadPermission();
  if (!threadId) {
    draftPermission = {mode, revision:0};
    syncPermissionControl();
    return toast(selected.label);
  }
  if (!state.connected) return toast('连接已断开，请重新连接后修改权限');
  saving.add(threadId);
  syncPermissionControl();
  try {
    const result = await rpc('host/library', {action:'permission', threadId, mode, revision:previous.revision});
    receiveThreadPermission(threadId, result);
    if (threadId === currentId() && currentThreadPermission().revision === result.revision) toast(selected.label);
  } catch (error) {
    // 回执丢失时服务器可能已写入，只补读，不重放改权操作。
    await refreshThreadPermission(threadId);
    if (threadId === currentId()) toast('权限未能同步：' + error.message, 5200);
  } finally {
    saving.delete(threadId);
    if (threadId === currentId()) syncPermissionControl();
  }
}

function openPermissionMenu() {
  closeModelMenu();
  const {mode} = currentThreadPermission();
  loadPermissionProfiles({refresh:!!profiles && mode.startsWith(profilePrefix) && !availableOption(mode)});
  syncPermissionControl();
  setExpanded($('#modeButton'), $('#permissionMenu'), true);
}

export function closePermissionMenu() {
  setExpanded($('#modeButton'), $('#permissionMenu'), false);
}

function togglePermissionMenu() {
  if ($('#permissionMenu').hidden) openPermissionMenu(); else closePermissionMenu()
}

function choosePermissionMode(mode) {
  closePermissionMenu();
  const current = currentThreadPermission();
  if (mode === 'full-access' && current.mode !== 'full-access') {
    const dialog = $('#fullAccessDialog');
    confirmation = {id:currentId(), revision:current.revision};
    if (!dialog.open) dialog.showModal();
    return
  }
  return setPermissionMode(mode)
}
