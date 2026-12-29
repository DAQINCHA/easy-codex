import { createBufferedStorage } from '../ui/core.js';

// 一个团队入口共用一份本机偏好。即使全部取消，也保留空记录，避免旧设置再次生效。
export function createGroupPreferences(storage, onSaveError) {
  const key = 'easy-baton-team-group-preferences';
  const buffer = createBufferedStorage(storage, onSaveError);
  let knownIds;

  function object(text) {
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {}
    return {};
  }

  function read(text = buffer.read(key)) {
    const {defaultId, expanded} = object(text);
    return {
      defaultId:typeof defaultId === 'string' ? defaultId : '',
      expanded:expanded && typeof expanded === 'object' && !Array.isArray(expanded) ? expanded : {},
    };
  }

  function sync({workspaceId, workspaces}, {groups, groupAliases}) {
    if (!workspaceId || !Array.isArray(groups)) return;
    const saved = buffer.read(key);
    if (saved === null && !groupAliases) return;
    const ids = new Set(groups.map(group => group.id));
    const next = read(saved);
    if (saved === null) {
      // 先取首次打开的工作空间，再按菜单顺序补缺。旧键保留给原版本。
      const order = new Set([workspaceId, ...workspaces.map(row => row.id)]);
      for (const space of order) {
        const aliases = groupAliases[space];
        if (!aliases) continue;
        const preferred = buffer.read('easy-baton-default-group:' + space);
        const expansion = object(buffer.read('easy-baton-sidebar-project-expansion:' + space));
        for (const [oldId, id] of Object.entries(aliases)) {
          if (!ids.has(id)) continue;
          if (!next.defaultId && preferred === oldId) next.defaultId = id;
          const open = expansion['group:' + oldId];
          if (typeof open === 'boolean') next.expanded[id] ??= open;
        }
      }
    }
    // 其他标签页可能先收到新建通知。日常更新只清理本页确实看到被删除的文件夹。
    const removed = id => !ids.has(id) && (groupAliases || !knownIds || knownIds.has(id));
    if (removed(next.defaultId)) next.defaultId = '';
    for (const [id, open] of Object.entries(next.expanded)) {
      if (removed(id) || typeof open !== 'boolean') delete next.expanded[id];
    }
    knownIds = ids;
    const text = JSON.stringify(next);
    if (saved !== text) buffer.write(key, text);
  }

  // 每次在最新记录上修改一项，保留其他标签页刚刚保存的选择。
  return {
    key, read, sync,
    setDefault(id) {
      return buffer.write(key, JSON.stringify({...read(), defaultId:id}));
    },
    setExpanded(id, open) {
      const next = read();
      next.expanded[id] = open;
      return buffer.write(key, JSON.stringify(next));
    },
  };
}
