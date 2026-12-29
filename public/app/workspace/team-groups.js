import { icon as uiIcon } from '../ui/icons.js';
import { teamGroupReorder } from '../ui/core.js';
import { agentStorage, config, rpc } from '../connection/access.js';
import { captureDraft } from '../composer/drafts.js';
import { $, createButton, editLabel, element, setExpanded, state, toast } from '../ui/context.js';
import { renderThreads, showEmpty } from '../threads/list.js';
import { showSidebarMenu } from '../threads/versions.js';
import { dismissMenuOutside } from '../ui/settings.js';
import { closeWorkspaceMenu, workspaceMenuKeydown } from './picker.js';
import { createGroupPreferences } from './group-preferences.js';

export const groupPreferences = createGroupPreferences(agentStorage,
  () => toast('本机文件夹偏好未能保存，当前页面仍可使用。', 5000));
let visitWorkspace;
const ungrouped = {id:'', name:'未分组'};
const groups = () => state.library.groups || [];
const find = id => groups().find(group => group.id === id);
export const groupFor = thread => find(state.library.byThread?.[thread?.id]) || ungrouped;
export const groupKey = id => id ? 'group:' + id : '__tasks__';

export function currentFolder() {
  return state.active ? groupFor(state.active) : find(state.newGroupId ?? groupPreferences.read().defaultId) || ungrouped;
}

// 本机默认只在侧栏提前。拖动和上移、下移都跳过它，保留团队的共享顺序。
function sidebarFolders() {
  const {defaultId, expanded} = groupPreferences.read();
  const preferred = find(defaultId);
  const movable = preferred ? groups().filter(group => group !== preferred) : groups();
  return {preferred, movable, expanded};
}

export function teamGroups(ordered, pins) {
  const result = new Map();
  const {preferred, movable, expanded} = sidebarFolders();
  const add = (key, {name, id}, flags) => result.set(key, {
    key, name, id, threads:[], expanded:id ? expanded[id] ?? true : undefined, ...flags
  });
  if (ordered.some(row => pins.has(row.id))) add('__pinned__', {name:'置顶'});
  if (preferred) add(groupKey(preferred.id), preferred, {isDefault:true});
  for (const group of movable) add(groupKey(group.id), group, {canReorder:movable.length > 1});
  if (groups().length || ordered.some(row => !pins.has(row.id))) add('__tasks__', ungrouped);
  for (const row of ordered) {
    const key = pins.has(row.id) ? '__pinned__' : groupKey(groupFor(row).id);
    result.get(key).threads.push(row);
  }
  return result;
}

function reveal(id) {
  const header = document.querySelector('[data-project="' + groupKey(id) + '"] .sidebar-project-row');
  if (header?.getAttribute('aria-expanded') === 'false') header.click();
  header?.scrollIntoView({block:'nearest'});
}

function createGroup(threadId, selected) {
  editLabel('新建文件夹', '', 40, async (name, current) => {
    const result = await rpc('host/library', {action:'group/create', name, threadId});
    if (!current()) return;
    if (selected) state.newGroupId = result.id;
    syncGroupControl();
    reveal(result.id);
  });
}

async function change(params) {
  try {
    await rpc('host/library', params);
    if (params.action === 'group/move') reveal(params.id);
    return true;
  } catch (error) { toast(error.message); return false; }
}

export function groupMenu(group, trigger) {
  const {preferred, movable} = sidebarFolders();
  const {id} = group, current = id === preferred?.id;
  const index = movable.findIndex(row => row.id === id);
  $('#defaultGroupLabel').textContent = current ? '取消本机默认' : '设为本机默认';
  $('#groupUp').hidden = index < 1;
  $('#groupDown').hidden = index < 0 || index === movable.length - 1;
  showSidebarMenu(trigger, action => {
    const latest = find(id);
    if (!latest) return toast('文件夹已移除');
    const {name} = latest;
    if (action === 'defaultGroup') {
      if (current && groupPreferences.read().defaultId !== id) return toast('本机默认文件夹已更改');
      const saved = groupPreferences.setDefault(current ? '' : id);
      renderThreads();
      if (saved) toast(current ? '已取消默认文件夹' : '本机所有团队工作空间的新对话将默认存到“' + name + '”');
    } else if (action === 'renameGroup') {
      editLabel('重命名文件夹', name, 40, name => rpc('host/library', {action:'group/rename', id, name}));
    } else if (action === 'removeGroup') {
      if (confirm('从所有团队工作空间删除文件夹“' + name + '”？\n对话会回到各自工作空间的“未分组”，文件、置顶和归档记录都保留。')) {
        change({action:'group/delete', id, scope:'team'});
      }
    } else {
      const {movable: rows} = sidebarFolders();
      const currentIndex = rows.findIndex(row => row.id === id);
      const target = rows[currentIndex + (action === 'groupDown' ? 1 : -1)];
      const params = teamGroupReorder(rows, id, target?.id);
      if (params) change(params);
    }
  });
}

function choices(list, current, select, items = [...groups(), ungrouped], folderIcon = 'folderOpen') {
  const focused = list.contains(document.activeElement) ? document.activeElement.value : undefined;
  list.replaceChildren();
  for (const {id, name} of items) {
    const button = createButton();
    button.value = id;
    button.setAttribute('role', 'menuitemradio');
    button.setAttribute('aria-checked', String(current === id));
    button.innerHTML = uiIcon(id ? folderIcon : 'messageSquare') + '<span></span>' +
      (current === id ? uiIcon('check') : '');
    button.querySelector('span:not(.icon-slot)').textContent = name;
    button.onclick = () => select(id);
    list.append(button);
  }
  if (focused !== undefined) {
    const target = [...list.children].find(row => row.value === focused);
    (target || list.querySelector('[aria-checked=true]'))?.focus({preventScroll:true});
  }
}

export function moveToFolder(thread) {
  const dialog = $('#moveDialog');
  const refresh = () => choices($('#moveTargets'), groupFor(thread).id, async id => {
    if (await change({action:'group/move', id, threadId:thread.id})) dialog.close();
  });
  refresh();
  document.addEventListener('librarychange', refresh);
  dialog.addEventListener('close', () => document.removeEventListener('librarychange', refresh), {once:true});
  $('#moveToNew').onclick = () => { dialog.close(); createGroup(thread.id); };
  dialog.showModal();
}

export function folderOptions() {
  const threadId = state.active?.id;
  choices($('#workspaceOptions'), currentFolder().id, id => {
    closeWorkspaceMenu();
    if (threadId) change({action:'group/move', id, threadId});
    else {
      state.newGroupId = id;
      syncGroupControl();
    }
  });
  $('#chooseNewWorkspace').onclick = () => { closeWorkspaceMenu(); createGroup(threadId, !threadId); };
}

export function syncGroupControl() {
  if (!config.team) return;
  const current = currentFolder();
  $('#composerProjectLabel').textContent = current.name;
  const button = $('#composerProjectButton');
  button.title = (state.active ? '移动对话' : '选择存放对话的文件夹') + ' · ' + current.name;
  button.setAttribute('aria-label', button.title);
  if (!$('#workspaceMenu').hidden) folderOptions();
}

export function setTeamWorkspaceMenuOpen(open) {
  const button = $('#teamWorkspace'), menu = $('#teamWorkspaceMenu');
  if (!open && menu.hidden) return;
  const restoreFocus = menu.contains(document.activeElement);
  setExpanded(button, menu, open);
  if (open) menu.querySelector('[aria-checked=true]')?.focus();
  else if (restoreFocus) button.focus({preventScroll:true});
}

export function teamPage(workspace = config.workspaceId) {
  return '/?' + new URLSearchParams({workspace:workspace || ''});
}

export function updateTeamWorkspaces({workspaces, defaultId}) {
  if (!config.team) return;
  const current = workspaces.find(row => row.id === config.workspaceId);
  if (!current) {
    if (config.workspaceId || defaultId) {
      captureDraft();
      location.replace(teamPage(defaultId || ''));
    }
    return;
  }
  config.workspaces = workspaces;
  $('#teamWorkspace').setAttribute('aria-label', '工作空间，当前为' + current.name);
  choices($('#teamWorkspaceMenu'), current.id, id => {
    setTeamWorkspaceMenuOpen(false);
    if (id !== current.id) visitWorkspace(id);
  }, workspaces, 'folderCog');
  if (state.workspaceContext) {
    state.workspaceContext.project = current.name;
    $('#projectName').textContent = current.name;
    if (!state.active) showEmpty();
  }
}

export function initTeamGroups(onVisitWorkspace) {
  visitWorkspace = onVisitWorkspace;
  window.addEventListener('storage', event => {
    if (event.key === groupPreferences.key || event.key === null) renderThreads();
  });
  $('#teamWorkspace').hidden = $('#newGroup').hidden = $('#moveSession').hidden = false;
  $('#newGroup').onclick = () => createGroup();
  $('#workspaceMenu').setAttribute('aria-label', '对话文件夹');
  $('#workspaceOptions').setAttribute('aria-label', '已有文件夹');
  $('#chooseNewWorkspace').innerHTML = uiIcon('plus') + '新建文件夹';
  $('#chooseNewWorkspace').setAttribute('aria-controls', 'labelDialog');
  const button = $('#teamWorkspace'), menu = $('#teamWorkspaceMenu');
  const close = () => setTeamWorkspaceMenuOpen(false);
  button.onclick = () => setTeamWorkspaceMenuOpen(menu.hidden);
  button.onkeydown = event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    setTeamWorkspaceMenuOpen(true);
  };
  menu.onkeydown = event => workspaceMenuKeydown(event, close);
  dismissMenuOutside(button, menu, close);
  history.replaceState(null, '', teamPage());
  updateTeamWorkspaces(config);
  initDrag();
}

function initDrag() {
  const list = $('#threadList'), scroller = list.parentElement;
  let press, preview, target, frame, suppressClick = false;

  function start(event, point, pointerId) {
    cancel();
    suppressClick = false;
    if (event.target.closest('.session-options, .workspace-action')) return;
    const row = event.target.closest('.team-draggable');
    if (!row) return;
    press = {
      row, pointerId, x:point.clientX, y:point.clientY,
      threadId:row.dataset.id, groupId:row.closest('section').dataset.folder
    };
    if (pointerId == null) press.timer = setTimeout(begin, 420);
    else row.setPointerCapture(pointerId);
  }

  function begin() {
    if (!list.contains(press.row)) return cancel();
    // 以眼前的顺序确定前后，避免别人的同步操作在松手时反转插入方向。
    press.order = sidebarFolders().movable;
    list.dataset.teamDrag = 'active';
    press.row.classList.add('moving');
    preview = element('div', 'team-drag-preview', (press.row.querySelector('.thread-name') || press.row).textContent);
    document.body.append(preview);
    press.margin = preview.offsetWidth / 2 + 6;
    positionPreview(press.x, press.y);
  }

  function positionPreview(x, y) {
    const offset = press.pointerId == null ? 50 : 30;
    const {margin} = press;
    preview.style.left = Math.max(margin, Math.min(innerWidth - margin, x)) + 'px';
    preview.style.top = (y < offset + 20 ? y + offset : y - offset) + 'px';
  }

  function destination(x, y) {
    const section = document.elementFromPoint(x, y)?.closest('.sidebar-project-group');
    const id = section?.dataset.folder;
    if (id == null || !list.contains(section)) return null;
    const {threadId, groupId} = press;
    if (threadId) {
      const current = state.library.byThread?.[threadId];
      if (current == null || current === id || (id && !find(id))) return null;
      return {section, mark:'drop-inside', params:{action:'group/move', threadId, id}};
    }
    const params = teamGroupReorder(press.order, groupId, id);
    return params && {section, mark:params.after ? 'drop-after' : 'drop-before', params};
  }

  function highlight(next) {
    if (next?.section === target?.section && next?.mark === target?.mark) return;
    target?.section.classList.remove(target.mark);
    target = next;
    target?.section.classList.add(target.mark);
  }

  function move({clientX:x, clientY:y}) {
    press.moved = true;
    positionPreview(x, y);
    cancelAnimationFrame(frame);
    const {left, right, top, bottom} = scroller.getBoundingClientRect();
    const inside = x >= left && x < right && y >= top && y < bottom;
    const step = !inside ? 0 : y < top + 32 ? -6 : y > bottom - 32 ? 6 : 0;
    function scroll() {
      const prev = scroller.scrollTop;
      scroller.scrollTop += step;
      highlight(destination(x, y));
      if (prev !== scroller.scrollTop) frame = requestAnimationFrame(scroll);
    }
    highlight(destination(x, y));
    if (step) frame = requestAnimationFrame(scroll);
  }

  function cancel() {
    if (!press) return;
    const {row, pointerId, timer} = press;
    press = null;
    clearTimeout(timer);
    if (pointerId != null && row.hasPointerCapture(pointerId)) row.releasePointerCapture(pointerId);
    if (!preview) return;
    cancelAnimationFrame(frame);
    highlight(null);
    preview.remove();
    preview = null;
    row.classList.remove('moving');
    const refresh = list.dataset.teamDrag === 'refresh';
    delete list.dataset.teamDrag;
    suppressClick = true;
    if (refresh) renderThreads();
  }

  function finish(point) {
    const next = press.moved && destination(point.clientX, point.clientY);
    cancel();
    if (next) void change(next.params);
  }

  // 桌面端直接跟踪鼠标，按钮仍可单击，移出侧栏松手则取消。
  list.onpointerdown = event => {
    if (event.pointerType !== 'touch' && event.isPrimary && event.button === 0) {
      start(event, event, event.pointerId);
    }
  };
  list.onpointermove = event => {
    if (event.pointerId !== press?.pointerId) return;
    if (!preview && Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 5) begin();
    if (preview) move(event);
  };
  list.onpointerup = event => { if (event.pointerId === press?.pointerId) finish(event); };
  list.onpointercancel = list.onlostpointercapture = event => {
    if (event.pointerId === press?.pointerId) cancel();
  };
  list.addEventListener('click', event => {
    if (suppressClick && event.detail) {
      suppressClick = false;
      event.stopImmediatePropagation();
      event.preventDefault();
    }
  }, true);

  // 长按生效前保留正常滚动及侧栏滑动手势。
  list.addEventListener('touchstart', event => {
    if (event.touches.length !== 1) return cancel();
    start(event, event.touches[0]);
  }, {passive:true});
  list.addEventListener('touchmove', event => {
    if (!press || press.pointerId != null) return;
    if (event.touches.length !== 1 || !event.cancelable) return cancel();
    const point = event.touches[0];
    const moved = Math.hypot(point.clientX - press.x, point.clientY - press.y) > 8;
    if (!preview) {
      if (moved) cancel();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (moved || press.moved) move(point);
  }, {passive:false});
  list.addEventListener('touchend', event => {
    if (!press || press.pointerId != null) return;
    if (preview) event.preventDefault();
    finish(event.changedTouches[0]);
  }, {passive:false});
  list.addEventListener('touchcancel', cancel);
  list.oncontextmenu = event => { if (press) event.preventDefault(); };
  window.addEventListener('blur', cancel);
  document.addEventListener('keydown', event => {
    if (press && event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  });
}
