import { $, createButton, editLabel, state, toast } from "../ui/context.js";
import { branchFamily } from "../ui/core.js";
import { icon } from "../ui/icons.js";
import { rpc } from "../connection/access.js";
import { openThread, openBranch } from "./history.js";
import { archiveThread, deleteThread, titleOf, updateThreadName } from "./list.js";
import { activeTurnId } from "../connection/sync.js";
import { canSwitchWithAttachments, refreshComposer, sendDraft } from "../composer/input.js";
import { currentThreadPermission, permissionBlockReason, permissionLabel, receiveThreadPermission, refreshThreadPermission } from "../composer/permissions.js";
import { showMessageAttachments } from "../media/attachments.js";
import { moveToFolder } from "../workspace/team-groups.js";

const versionLabels = {branch:"分支", retry:"重新生成", edit:"编辑"};

function renameSession(thread) {
  const {id} = thread;
  editLabel('修改会话名', thread.name || titleOf(thread), 120, async (name, current) => {
    await rpc('thread/name/set', {threadId:id, name});
    if (current()) updateThreadName(id, name);
  }, '会话名称');
}

function showVersions(id, versions) {
  const dialog = $('#sessionHistoryDialog');
  const list = $('#sessionVersions');
  list.hidden = versions.length < 2;
  list.replaceChildren();
  for (const [index, version] of versions.entries()) {
    const button = document.createElement('button');
    const related = state.threads.get(version.id);
    button.textContent = [index + 1, versionLabels[version.kind] || '原对话', related ? titleOf(related) : version.id.slice(-8)].join(' · ');
    button.disabled = version.id === id;
    button.onclick = () => { dialog.close(); openThread(version.id) };
    list.append(button);
  }
  dialog.onclose = () => {
    if (dialog.open) return;
    list.replaceChildren();
    dialog.onclose = null;
  };
  dialog.showModal();
}

export function sessionOptions(thread, trigger) {
  const {id} = thread;
  const versions = branchFamily(state.library.branches, id);
  const pinned = state.library.pins.includes(id);
  $('#pinSession').innerHTML = pinned ? icon('pinOff') + '取消置顶' : icon('pin') + '置顶';
  $('#showVersions').hidden = versions.length < 2;
  showSidebarMenu(trigger, async action => {
    switch (action) {
      case 'pinSession':
        try {
          await rpc('host/library', {action:pinned ? 'unpin' : 'pin', threadId:id});
        } catch (error) { toast(error.message) }
        break;
      case 'renameSession': renameSession(thread); break;
      case 'moveSession': moveToFolder(thread); break;
      case 'showVersions': showVersions(id, versions); break;
      case 'archiveSession': archiveThread(thread); break;
      case 'deleteSession': deleteThread(thread); break;
    }
  });
}

export function showSidebarMenu(trigger, onAction) {
  const dialog = document.getElementById(trigger.getAttribute('aria-controls'));
  dialog.setAttribute('aria-label', trigger.getAttribute('aria-label'));
  dialog.onclick = event => {
    const action = event.target.closest('button');
    if (!action && event.target !== dialog) return;
    dialog.close();
    if (action && !action.hidden && !action.disabled) onAction(action.id);
  };
  dialog.onkeydown = event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const buttons = [...dialog.querySelectorAll('button:not([hidden])')];
    const step = event.key === 'ArrowDown' ? 1 : -1;
    buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length].focus();
  };
  const rect = trigger.getBoundingClientRect();
  trigger.setAttribute('aria-expanded', 'true');
  dialog.onclose = () => {
    if (dialog.open) return;
    trigger.setAttribute('aria-expanded', 'false');
    dialog.onclick = dialog.onkeydown = dialog.onclose = null;
  };
  dialog.showModal();
  const below = rect.bottom + 4;
  const top = below + dialog.offsetHeight <= innerHeight - 8 ? below : rect.top - dialog.offsetHeight - 4;
  dialog.style.top = Math.max(8, top) + 'px';
  dialog.style.left = Math.max(8, Math.min(rect.left, innerWidth - dialog.offsetWidth - 8)) + 'px';
}

export function historyActions(el, turnId, user) {
  if (state.active?.readOnly) return;
  let trigger = el.querySelector('.history-actions');
  if (!trigger) {
    trigger = createButton('history-actions', '编辑 · 重试 · 分支');
    el.append(trigger);
  }
  trigger.onclick = () => {
    const threadId = state.active?.id;
    if (!threadId || activeTurnId()) return toast('请先等待当前任务完成');
    let originalPermission = currentThreadPermission();
    const dialog = $('#versionDialog');
    const {text, files, other:attachments} = user;
    const field = $('#editedMessage');
    field.value = text;
    showMessageAttachments(field, user);
    const hint = $('#versionHint');
    hint.textContent = ('保留原会话。重试使用原消息，编辑使用上面的文字。' +
      (state.planMode ? '当前为只读计划模式。' : '将按当前模型和权限执行。'));
    const buttons = dialog.querySelectorAll('[data-fork]');
    dialog.onclose = () => {
      if (dialog.open) return;
      buttons.forEach(button => button.onclick = null);
      dialog.onclose = null;
    };
    for (const button of buttons) {
      button.disabled = false;
      button.onclick = async function submitVersion() {
        // 对话框可能已关闭又打开，旧请求不能继续操作新窗口。
        const current = () => dialog.open && state.active?.id === threadId && button.onclick === submitVersion;
        if (!current() || button.hidden || !canSwitchWithAttachments(hint)) return;
        const reason = permissionBlockReason(originalPermission);
        if (reason) {
          // 允许核对新权限后再次点击，不必关闭编辑窗口并丢失已修改的文字。
          originalPermission = currentThreadPermission();
          hint.textContent = reason + '。当前权限为“' + permissionLabel(originalPermission.mode) + '”。';
          return;
        }
        const kind = button.dataset.fork;
        const prompt = kind === 'edit' ? field.value.trim() : text;
        if (kind !== 'branch' && !prompt.trim() && !files.length && !attachments.some(part => /image/i.test(part.type))) {
          hint.textContent = '请输入消息。';
          return;
        }
        buttons.forEach(node => node.disabled = true);
        try {
          // edit 按提问前的位置复制历史，发送由客户端单独控制。
          const {thread, threadPermission} = await rpc('host/thread/fork', {
            threadId, turnId, kind, model:state.selectedModel, threadPermission:originalPermission
          });
          if (!current()) return;
          dialog.close();
          receiveThreadPermission(thread.id, threadPermission);
          openBranch(thread);
          if (kind !== 'branch') {
            $('#prompt').value = prompt;
            state.composerMentions.push(...files);
            refreshComposer();
            const blocked = threadPermission ? permissionBlockReason(threadPermission) : '无法确认分支权限，请刷新页面后重试';
            if (blocked) return toast(blocked);
            await sendDraft({attachments, replay:true});
          } else {
            $('#prompt').focus();
          }
        } catch (error) {
          if (!current()) return;
          if (error.code === 'thread_permission_changed') void refreshThreadPermission(threadId);
          hint.textContent = error.message;
          buttons.forEach(node => node.disabled = false);
        }
      };
    }
    dialog.showModal();
  };
}
