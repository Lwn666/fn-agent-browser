export const BLOCKED_URL_PATTERNS = [
  "file://*",
  "chrome://*",
  "chrome-untrusted://*",
  "chrome-extension://*",
  "devtools://*",
  "view-source:*",
  "http://127.*",
  "https://127.*",
  "http://localhost:*",
  "https://localhost:*",
  "http://[::1]*",
  "https://[::1]*",
  "http://169.254.169.254/*",
  "http://[fd00:ec2::254]*",
  "ws://127.*",
  "ws://localhost:*",
];

const ALLOWED_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "about:", "data:", "blob:"]);

export function isBlockedScheme(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) return true;
  if (parsed.protocol === "about:" && parsed.pathname !== "blank" && parsed.pathname !== "srcdoc") return true;
  return false;
}

export function isBlockedUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (isBlockedScheme(rawUrl)) return true;
  const host = parsed.hostname.toLowerCase();
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (bare === "::1" || bare === "0:0:0:0:0:0:0:1") return true;
  if (/^127\./.test(bare)) return true;
  if (bare === "169.254.169.254" || bare === "fd00:ec2::254") return true;
  return false;
}

export function fetchPatterns() {
  return BLOCKED_URL_PATTERNS.map((urlPattern) => ({ urlPattern, requestStage: "Request" }));
}
