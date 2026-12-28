export function setting(name) {
  const key = "EASY_CODEX_" + name;
  if (Object.hasOwn(process.env, key)) return process.env[key];
  // 只检查本次实际要用的设置，以免把旧配置当成缺省值。
  for (const old of ["EASYTELL_" + name, "BATON_" + name]) {
    if (Object.hasOwn(process.env, old)) throw new Error(`${old} 已停用，请改用 ${key}`);
  }
}

export function checkAgentSetting() {
  if ((setting("AGENT") ?? "codex") !== "codex") throw new Error("EASY_CODEX_AGENT 当前仅支持 codex");
}
