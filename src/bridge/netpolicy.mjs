export const BLOCKED_URL_PATTERNS = [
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

export function isBlockedUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  let host;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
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
