const SENSITIVE_PATH_RE = /auth|login|logout|sign[-_]?(?:in|out)|sso|oauth|passwd|password|token|secret|key|session|reset|confirm|verify|pay|cart|checkout|order|delete|remove|revoke|submit|action|callback|invite|activate|unsubscribe|admin|otp|credential/i;

export function isSensitiveUrl(raw) {
  if (!raw || raw === "about:blank") return false;
  if (typeof raw !== "string" || raw.length > 512) return true;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return true;
  }
  if (!/^https?:$/i.test(url.protocol)) return true;
  if (url.username || url.password) return true;
  if (url.search || url.hash) return true;
  if (SENSITIVE_PATH_RE.test(url.pathname)) return true;
  if (/[a-z0-9_-]{24,}|\d{7,}/i.test(url.pathname)) return true;
  return false;
}

export function safeRestoreUrl(raw) {
  if (raw === "about:blank") return "about:blank";
  if (isSensitiveUrl(raw)) return null;
  try {
    const u = new URL(raw);
    u.search = "";
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}
