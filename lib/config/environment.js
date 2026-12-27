// Keep existing installations working. A new setting takes precedence even when empty.
export function setting(name) {
  return process.env["EASY_CODEX_" + name] ?? process.env["EASYTELL_" + name] ?? process.env["BATON_" + name];
}
