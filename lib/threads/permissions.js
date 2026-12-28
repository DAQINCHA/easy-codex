const builtins = new Set(["default", "guardian-approvals", "full-access"]);
const profilePrefix = "profile:";

export function checkPermissionMode(mode, team = false) {
  if (builtins.has(mode)) return;
  const id = typeof mode === "string" && mode.startsWith(profilePrefix) && mode.slice(profilePrefix.length);
  if (team || !id || id !== id.trim() || id.startsWith(":") || /[\x00-\x1f]/.test(id) ||
      id.length > 512 || builtins.has(id.toLocaleLowerCase()) || id.toLocaleLowerCase() === "custom") {
    throw new Error("无效或不可用的会话权限，请重新选择");
  }
}

export function checkPermissionSelection(preference, team) {
  if (!Number.isSafeInteger(preference?.revision) || preference.revision < 0) {
    throw new Error("缺少有效的会话权限版本，请刷新页面后重试");
  }
  checkPermissionMode(preference.mode, team);
}

// 自定义权限按实际工作区列出。只改菜单时没有发送目录，从原生会话读取，不能依赖页面传入的路径。
export async function checkPermissionAvailable(mode, {request, cwd, threadId, workspace, team}) {
  checkPermissionMode(mode, team);
  if (mode === "guardian-approvals") {
    const {account} = await request("account/read", {refreshToken:false});
    if (account?.type !== "chatgpt") throw new Error("当前账号无法使用代我审批，请重新选择权限");
  }
  if (!mode.startsWith(profilePrefix)) return;
  if (!cwd && threadId) {
    const {thread} = await request("thread/read", {threadId, includeTurns:false});
    if (thread?.id !== threadId || !thread.cwd) throw new Error("无法读取会话工作区");
    cwd = workspace(thread.cwd);
  }
  const {data} = await request("permissionProfile/list", {cwd, limit:100});
  const id = mode.slice(profilePrefix.length);
  // 与菜单相同，大小写不同的同名项以首次出现为准，提交时仍核对原始编号。
  const profile = Array.isArray(data) && data.find(row =>
    typeof row?.id === "string" && row.id.trim().toLocaleLowerCase() === id.toLocaleLowerCase());
  if (!profile || profile.id.trim() !== id || profile.allowed === false) {
    throw new Error("当前工作区的自定义权限不可用，请重新选择");
  }
}

export function permissionPolicy(mode, {cwd, plan = false, start = false}) {
  if (plan) return start ? {sandbox:"read-only", approvalPolicy:"never"} :
    {permissions:null, approvalPolicy:"never", approvalsReviewer:null, sandboxPolicy:{type:"readOnly", networkAccess:false}};
  checkPermissionMode(mode);
  if (mode.startsWith(profilePrefix)) {
    const permissions = mode.slice(profilePrefix.length);
    return start ? {permissions} : {permissions, approvalPolicy:null, approvalsReviewer:null};
  }
  const full = mode === "full-access";
  const approvals = {
    approvalPolicy:full ? "never" : "on-request",
    approvalsReviewer:mode === "guardian-approvals" ? "auto_review" : "user",
  };
  if (start) return {...approvals, sandbox:full ? "danger-full-access" : "workspace-write"};
  const sandboxPolicy = full ? {type:"dangerFullAccess"} : {
    type:"workspaceWrite", writableRoots:cwd ? [cwd] : [], networkAccess:false,
    excludeTmpdirEnvVar:false, excludeSlashTmp:false,
  };
  return {...approvals, permissions:null, sandboxPolicy};
}

// 仅转交网页实际用到的参数。原始 sandboxPolicy、permissions 等均不能覆盖服务端策略。
export function nativeTurnParams({threadId, threadPermission, input, cwd, model, effort, collaborationMode}) {
  const policy = permissionPolicy(threadPermission.mode, {cwd, plan:collaborationMode?.mode === "plan"});
  return {threadId, input, cwd, model, effort, collaborationMode, ...policy};
}
