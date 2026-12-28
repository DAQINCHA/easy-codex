import { syncPermissionControl } from "../composer/permissions.js";
import { agentFetch, apiPath, rpc } from "../connection/access.js";
import { createLatestRequestGate } from "./core.js";
import { $, element, setExpanded, state, toast } from "./context.js";

const accountRequestGate = createLatestRequestGate();
const accountUsageRequestGate = createLatestRequestGate();
let accountUsageRefreshTimer;

// 与 Codex 的订阅档位名称一致，按账号返回的套餐标识显示。
const planLabels = new Map([
  ["free", "Free"], ["go", "Go"], ["plus", "Plus"],
  ["prolite", "Pro 100"], ["pro", "Pro 200"], ["promax", "Pro 500"],
  ["team", "Business"], ["self_serve_business_usage_based", "Business"],
  ["self_serve_business_prolite", "Business Premium"],
  ["business", "Enterprise"], ["enterprise", "Enterprise"], ["ent26", "Enterprise"],
  ["edu", "Edu"], ["edu_plus", "Edu Plus"], ["edu_pro", "Edu Pro"],
]);

function accountPlanLabel(planType) {
  const label = planLabels.get(planType?.toLowerCase());
  return label ? `ChatGPT ${label}` : "ChatGPT 账号";
}

export function initAccount() {
  $('#accountButton').addEventListener('click', () => toggleAccountMenu());
  $('#accountLogout').addEventListener('click', logout);
}

async function logout() {
  if ($('#accountLogout').hidden) return;
  if (!confirm('确定退出登录吗？')) return;
  try {
    await rpc('account/logout');
    toggleAccountMenu(false);
    await loadAccount(true)
  } catch (error) {
    toast(error.message)
  }
}

export async function loadAccount(refresh = false) {
  clearTimeout(accountUsageRefreshTimer);
  const requestId = accountRequestGate.next();
  accountUsageRequestGate.next();
  const detail = visibleUsageDetails();
  if (detail) detail.textContent = '正在读取额度…';
  try {
    const response = await agentFetch(`/api/account${refresh ? '?refresh=1' : ''}`, {cache: 'no-store'}), account = await response.json();
    if (!response.ok) throw new Error(account.error || '无法加载账号');
    if (!accountRequestGate.isCurrent(requestId)) return;
    renderAccount(account);
    loadAccountUsage();
  } catch {
    if (accountRequestGate.isCurrent(requestId)) {
      renderAccount({displayName: null, avatarUrl: null, planType: null, initials: '?'});
      loadAccountUsage();
    }
  }
}

function visibleUsageDetails() {
  if ($('#usageDialog').open) return $('#usageDetails');
  return $('#toolsMenu').hidden ? null : $('#sidebarUsageDetails');
}

export function scheduleAccountUsageRefresh() {
  clearTimeout(accountUsageRefreshTimer);
  if (document.hidden || !visibleUsageDetails()) return;
  accountUsageRefreshTimer = setTimeout(loadAccountUsage, 500);
}

export async function loadAccountUsage() {
  const detail = visibleUsageDetails();
  if (!detail || document.hidden) return;
  clearTimeout(accountUsageRefreshTimer);
  const requestId = accountUsageRequestGate.next();
  if (!state.connected) {
    detail.textContent = '等待连接 Codex…';
    return;
  }
  if (state.account?.type === 'apiKey') {
    detail.textContent = 'API 密钥模式不提供订阅额度';
    return;
  }
  if (!detail.hasChildNodes()) detail.textContent = '正在读取额度…';
  const current = () => detail === visibleUsageDetails() && accountUsageRequestGate.isCurrent(requestId);
  try {
    const usage = await rpc('account/rateLimits/read');
    if (current()) renderAccountUsage(usage, detail);
  } catch {
    if (current()) detail.textContent = '暂时无法读取额度，请稍后重试';
  }
}

const percent = new Intl.NumberFormat('zh-CN', {style:'percent', maximumFractionDigits:1});

export function quotaTime(timestamp, compact) {
  return new Date(timestamp).toLocaleString('zh-CN', compact
    ? {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'} : undefined);
}

// 比例统一为 0–1，重置时间为毫秒。没有比例时不画进度条。
export function appendQuotaWindow(detail, name, {fraction, amount, disabled, resetsAt}) {
  const compact = Boolean(detail.closest('#sidebarUsageDetails'));
  const line = document.createElement('div');
  line.className = 'usage-detail';
  const label = document.createElement('strong');
  const hasBar = !disabled && Number.isFinite(fraction);
  const remaining = hasBar ? percent.format(fraction) : amount ?? '未知';
  if (compact) {
    line.append(name);
    if (hasBar) {
      const bar = document.createElement('progress');
      bar.max = 100;
      bar.value = fraction * 100;
      bar.setAttribute('aria-hidden', 'true');
      line.append(bar);
    }
  }
  label.textContent = (compact ? '' : name) + (disabled ? '不可用' : (compact ? '' : '剩余 ') + remaining);
  line.append(label);
  if (resetsAt) {
    const time = document.createElement('small');
    time.textContent = quotaTime(resetsAt, compact) + ' 重置';
    line.append(time);
  }
  detail.append(line);
}

function renderAccountUsage(usage, detail) {
  const compact = Boolean(detail.closest('#sidebarUsageDetails'));
  detail.replaceChildren();
  const limits = usage?.rateLimits;
  const windows = [limits?.primary, limits?.secondary].filter(item => Number.isFinite(item?.usedPercent));
  if (!windows.length) {
    detail.textContent = '暂无可用额度数据';
    return;
  }
  if (usage.recordedAt) {
    detail.append(element('small', undefined, (compact ? '' : 'Codex ') + '最近记录 · ' + quotaTime(usage.recordedAt, compact)));
  }
  for (const [duration, name] of [[300, '5 小时'], [10080, '本周']]) {
    const limit = windows.find(item => item.windowDurationMins === duration);
    if (!limit) continue;
    const remaining = Math.max(0, Math.min(100, 100 - limit.usedPercent));
    appendQuotaWindow(detail, name, {fraction:remaining / 100, resetsAt:limit.resetsAt * 1000});
  }
}

function renderAccount(account) {
  state.account = account;
  syncPermissionControl();
  const button = $('#accountButton');
  button.hidden = true;
  $('#accountLogout').hidden = true;
  toggleAccountMenu(false);
  if (state.config.team || account?.avatarUrl !== '/api/account/avatar') return;

  // 只在真实头像加载成功后显示入口，失败时不占位。
  const image = new Image();
  image.alt = '';
  image.onload = () => {
    if (account !== state.account) return;
    const displayName = account.remote || account.displayName === 'Profile' ? '' : account.displayName?.trim();
    button.title = displayName || (account.remote ? '管理员' : 'Codex 账号');
    $('#accountMenuName').textContent = button.title;
    $('#accountMenuSubtitle').textContent = accountPlanLabel(account.planType);
    $('#accountMenuAvatar').replaceChildren(image.cloneNode());
    $('#accountAvatar').replaceChildren(image);
    $('#accountLogout').hidden = !!account.remote;
    button.hidden = false;
  };
  image.src = apiPath(account.avatarUrl + '?v=' + Date.now());
}

export function toggleAccountMenu(force) {
  const menu = $('#accountMenu');
  const open = force ?? menu.hidden;
  setExpanded($('#accountButton'), menu, open);
}
