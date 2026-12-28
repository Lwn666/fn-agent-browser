// Environment handed to child processes (agent host, Chrome, MCP server).
// These processes never need the fnOS open-platform token or any other
// credential from the bridge's own environment: a remote token's host process
// runs arbitrary script code and can read process.env directly, and an
// unshare network namespace does not hide environment variables.
const SENSITIVE_EXACT = new Set(["TRIM_API_TOKEN", "FNAB_TOKEN", "FNAB_IDLE_ORIGINS", "FNAB_IDLE_MINUTES"]);
const SENSITIVE_KEY_RE =
  /(^|_)(SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|API_KEY|PRIVATE_KEY|ACCESS_KEY|TOKEN)(_|$)/i;

export function isSensitiveEnvKey(key) {
  const name = String(key || "");
  if (SENSITIVE_EXACT.has(name)) return true;
  if (/^FNAB_.*SECRET/i.test(name)) return true;
  return SENSITIVE_KEY_RE.test(name);
}

export function sanitizedEnv(extra = {}, base = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (!isSensitiveEnvKey(key)) out[key] = value;
  }
  for (const [key, value] of Object.entries(extra || {})) {
    if (!isSensitiveEnvKey(key)) out[key] = value;
  }
  return out;
}
