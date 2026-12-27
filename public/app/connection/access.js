import { uploadReference } from "../../shared/upload-path.js";

const encoded = globalThis.document?.querySelector?.('meta[name="webui-config"]')?.content;
export const config = encoded ? JSON.parse(decodeURIComponent(encoded)) : {};

export function apiPath(path) {
  if (!config.team) return path;
  const scope = new URLSearchParams({workspace:config.workspaceId || ''});
  return path + (path.includes('?') ? '&' : '?') + scope;
}

export function agentFetch(path, {json, ...options} = {}) {
  if (json !== undefined) {
    options.method = 'POST';
    options.headers = {'content-type':'application/json'};
    options.body = JSON.stringify(json);
  }
  return fetch(apiPath(path), options);
}

// Codex 沿用原站点的空前缀。
export const agentKey = name => name;
export const agentStorage = {
  getItem:key => localStorage.getItem(agentKey(key)),
  setItem:(key, value) => localStorage.setItem(agentKey(key), value),
  removeItem:key => localStorage.removeItem(agentKey(key)),
  getJSON(key, fallback) {
    try {
      const value = JSON.parse(agentStorage.getItem(key));
      if (value && typeof value === 'object' && Array.isArray(value) === Array.isArray(fallback)) return value;
    } catch {}
    return fallback;
  },
  setJSON:(key, value) => agentStorage.setItem(key, JSON.stringify(value)),
};

// 新标签页沿用上次打开的位置。此后只用当前标签页的选择，
// 包括明确选了“新对话”的空值。刷新时也不会跟着其它页面跳转。
export const tabSelection = {
  getItem(key) {
    const scoped = agentKey(key);
    const saved = sessionStorage.getItem(scoped);
    if (saved !== null) return saved || null;
    const initial = localStorage.getItem(scoped);
    sessionStorage.setItem(scoped, initial || '');
    return initial;
  },
  setItem(key, value, remember = true) {
    sessionStorage.setItem(agentKey(key), value ?? '');
    if (!remember) return;
    if (value == null) agentStorage.removeItem(key);
    else agentStorage.setItem(key, value);
  },
};

// 草稿只在编辑后归本标签页所有。清空时保留其它标签页随后写入的内容。
export const draftStorage = {
  getItem(key) {
    const own = sessionStorage.getItem(key);
    return own === null ? localStorage.getItem(key) : own || null;
  },
  setItem(key, value) {
    sessionStorage.setItem(key, value);
    localStorage.setItem(key, value);
  },
  removeItem(key, previous) {
    if (localStorage.getItem(key) === previous) localStorage.removeItem(key);
    sessionStorage.setItem(key, '');
  },
};

export function workspaceKey(name) {
  return config.team ? name + ':' + config.workspaceId : name;
}

export function workspaceUploadPath(path) {
  return uploadReference(path, "codex", config.team ? config.workspaceId : "", config.uploadsDir) ?? path;
}
