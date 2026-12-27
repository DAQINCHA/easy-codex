import { agentKey, agentStorage } from "../connection/access.js";
import { icon as uiIcon } from "./icons.js";
import { notificationThread, taskNotificationThread, waitingStates } from "../messages/surfaces.js";
import { rpc } from "../connection/bridge.js";
import { $, element, state } from "./context.js";
import { threadWorkspaceName, titleOf } from "../threads/list.js";

const preferenceKeys = {
  notifyBanner: 'easy-baton-task-banner',
  notifySound: 'easy-baton-task-sound',
  notifySystem: 'easy-baton-task-notify'
};
const AudioEngine = window.AudioContext || window.webkitAudioContext;
let audio, visitThread;

function needsAudio() {
  return AudioEngine && $('#notifySound').checked;
}

// 浏览器刷新后需要先有一次用户操作，才能在任务完成时直接播放。
async function unlockSound() {
  if (!audio || audio.state === 'closed') audio = new AudioEngine();
  if (audio.state !== 'running') await audio.resume();
}

function playSound(failed) {
  if (audio?.state !== 'running') return;
  const start = audio.currentTime;
  const notes = failed ? [523, 392] : [659, 880];
  notes.forEach((frequency, index) => {
    const time = start + index * 0.13;
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(0.085, time + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.38);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(time);
    oscillator.stop(time + 0.4);
  });
}

export function syncTaskNotifySettings() {
  const banner = $('#notifyBanner'), sound = $('#notifySound'), system = $('#notifySystem');
  const supported = typeof window.Notification?.requestPermission === 'function';
  banner.checked = agentStorage.getItem(preferenceKeys.notifyBanner) !== 'false';
  sound.disabled = $('#previewSound').disabled = !AudioEngine;
  sound.checked = !sound.disabled && agentStorage.getItem(preferenceKeys.notifySound) !== 'false';
  if (audio && !needsAudio() && $('#notificationOptions').hidden) {
    void audio.close().catch(() => {});
    audio = null;
  }
  if (!AudioEngine) $('#notifySoundHint').textContent = '此浏览器不支持提示音';
  system.disabled = !supported || Notification.permission === 'denied';
  system.checked = supported && Notification.permission === 'granted' && agentStorage.getItem(preferenceKeys.notifySystem) !== 'false';
  $('#notifySystemHint').textContent = system.disabled && !window.isSecureContext ? '需要通过 HTTPS 或本机地址访问'
    : !supported ? '此浏览器不支持系统通知'
    : system.disabled ? '请在浏览器的网站设置中允许通知'
    : '切换到其他窗口或标签页时提醒';
  const anyEnabled = banner.checked || sound.checked || system.checked;
  $('#taskNotifications').dataset.enabled = String(anyEnabled);
  $('#notifyState').textContent = anyEnabled ? '已开启' : '已关闭';
  if (!banner.checked) $('#taskBanners').replaceChildren();
}

export function initTaskNotifications(open) {
  visitThread = open;
  const status = $('#notifyStatus');
  $('#notificationOptions').addEventListener('toggle', event => {
    if (!event.currentTarget.hidden) status.textContent = '';
    syncTaskNotifySettings();
  });
  const audioError = () => { status.textContent = '无法播放提示音，请检查浏览器的声音权限。' };
  $('#previewSound').onclick = async () => {
    status.textContent = '';
    try {
      await unlockSound();
      playSound(false);
    } catch { audioError() }
  };
  for (const [id, key] of Object.entries(preferenceKeys)) {
    const input = $('#' + id);
    input.onchange = async () => {
      status.textContent = '';
      if (id === 'notifySystem' && input.checked && Notification.permission === 'default') {
        const origin = state;
        input.disabled = true;
        try { await Notification.requestPermission() } catch {}
        if (origin !== state) return syncTaskNotifySettings();
        input.checked = Notification.permission === 'granted';
        if (!input.checked) status.textContent = '未获得系统通知权限。';
      }
      if (id === 'notifySound' && input.checked) void unlockSound().catch(audioError);
      try { agentStorage.setItem(key, String(input.checked)) }
      catch { status.textContent = '无法保存设置，请检查浏览器存储权限。' }
      syncTaskNotifySettings();
    };
  }
  function enableAudioOnGesture() {
    if (needsAudio() && audio?.state !== 'running') void unlockSound().catch(audioError);
  }
  document.addEventListener('pointerup', enableAudioOnGesture, true);
  document.addEventListener('keydown', enableAudioOnGesture, true);
  window.addEventListener('storage', event => {
    const keys = Object.values(preferenceKeys);
    if (!event.key || keys.map(agentKey).includes(event.key)) syncTaskNotifySettings();
  });
  syncTaskNotifySettings();
}

function showBanner(thread, label, kind, pendingId) {
  const title = thread.name || thread.preview ? titleOf(thread) : '新对话';
  const icon = waitingStates[kind]?.icon || (kind === 'failed' ? 'triangleAlert' : 'check');
  const list = $('#taskBanners'), row = element('div', 'task-banner');
  row.dataset.state = kind;
  if (pendingId) row.dataset.pendingId = pendingId;
  row.innerHTML = `<button type="button" class="task-banner-open">
    ${uiIcon(icon)}<span><strong></strong><small></small></span>
  </button><button type="button" class="icon-button" aria-label="关闭通知">${uiIcon('x')}</button>`;
  row.querySelector('strong').textContent = label;
  row.querySelector('small').textContent = title;
  row.querySelector('.task-banner-open').title = label + '\n' + title;
  let timer;
  const pause = () => clearTimeout(timer);
  row.querySelector('.task-banner-open').onclick = async () => {
    pause();
    if (await visitThread(thread.id) !== false) row.remove();
  };
  row.querySelector('.icon-button').onclick = () => row.remove();
  list.prepend(row);
  if (list.children.length > 3) list.lastElementChild.remove();
  const dismiss = () => {
    pause();
    timer = setTimeout(() => row.remove(), 7000);
  };
  row.onpointerenter = pause;
  row.onpointerleave = dismiss;
  row.addEventListener('focusin', pause);
  row.addEventListener('focusout', dismiss);
  // 局域网 HTTP 无系统通知时，保留横幅直到用户切回页面。
  if (document.hidden) document.addEventListener('visibilitychange', dismiss, {once:true});
  else dismiss();
}

// 同一个事件会广播到每个标签页。仅记最近的编号，让前台页面优先处理。
const recentNotices = new Set();
function claimNotice(id) {
  const name = 'easy-baton-notified-turns';
  const key = agentKey(name);
  const scopedId = key + ':' + id;
  if (recentNotices.has(scopedId)) return false;
  recentNotices.add(scopedId);
  if (recentNotices.size > 32) recentNotices.delete(recentNotices.values().next().value);
  try {
    const recent = JSON.parse(localStorage.getItem(key) || '[]');
    if (recent.includes(id)) return false;
    localStorage.setItem(key, JSON.stringify([...recent.slice(-31), id]));
  } catch {}
  return true;
}

function scheduleNotice(deliver) {
  const delay = document.hidden ? 300 : document.hasFocus() ? 0 : 100;
  setTimeout(() => {
    if (navigator.locks) void navigator.locks.request('easy-baton-notifications', deliver).catch(deliver);
    else deliver();
  }, delay);
}

function cachedThread(threadId) {
  return state.active?.id === threadId ? state.active : state.threads.get(threadId);
}

export async function notifyPending(threadId, kind, id, stillPending) {
  const origin = state;
  if (!$('#notifyBanner').checked) return;
  const thread = await notificationThread(threadId, rpc, cachedThread(threadId));
  if (origin !== state || !thread) return;
  scheduleNotice(() => {
    if (origin !== state || !$('#notifyBanner').checked || !stillPending() || !claimNotice(id)) return;
    showBanner(thread, waitingStates[kind].label + ' · ' + threadWorkspaceName(thread), kind, id);
  });
}

export function clearPendingBanner(id) {
  for (const row of [...$('#taskBanners').children]) {
    if (row.dataset.pendingId === id) row.remove();
  }
}

export async function notifyTaskCompleted(params) {
  const origin = state;
  const {threadId, turn} = params;
  if ($('#taskNotifications').dataset.enabled !== 'true') return;
  const thread = await taskNotificationThread(params, rpc, cachedThread(threadId));
  if (origin !== state || !thread) return;
  const entry = {
    id:thread.id + ':' + turn.id, threadId, kind:turn.status,
    title:thread.name?.trim() || '新对话', workspace:threadWorkspaceName(thread)
  };
  scheduleNotice(() => {
    if (origin === state && $('#taskNotifications').dataset.enabled === 'true') deliverNotice(thread, entry);
  });
}

function deliverNotice(thread, entry) {
  if (!claimNotice(entry.id)) return;
  const {kind, threadId} = entry;
  const banner = $('#notifyBanner').checked, sound = $('#notifySound').checked, system = $('#notifySystem').checked;
  const failed = kind === 'failed';
  const action = waitingStates[kind]?.label || (failed ? '任务失败' : '任务完成');
  const label = action + ' · ' + (entry.workspace ?? threadWorkspaceName(thread));
  if (sound) {
    try { playSound(failed) } catch {}
  }
  if (system && (document.hidden || !document.hasFocus())) {
    try {
      // 锁屏通知只展示标题，不拿首条消息正文当作替代。
      const notice = new Notification(label, {
        body:entry.title || thread.name?.trim() || '新对话', tag:'baton-codex-' + entry.id, silent:true
      });
      notice.onclick = () => {
        notice.close();
        window.focus();
        visitThread(threadId);
      };
      return;
    } catch {}
  }
  if (banner) showBanner(thread, label, kind);
}
