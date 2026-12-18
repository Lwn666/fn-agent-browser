import dns from "node:dns/promises";
import net from "node:net";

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

function blockedIPv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 0) return true; // 0.0.0.0/8 (0.0.0.0 routes to localhost on Linux)
  if (a === 169 && b === 254) return true; // link-local, incl. metadata 169.254.169.254
  return false;
}

function blockedIPv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower === "0:0:0:0:0:0:0:1" || lower === "0:0:0:0:0:0:0:0") return true;
  if (lower === "fd00:ec2::254") return true;
  if (lower.startsWith("fe80:")) return true; // link-local
  // IPv4-mapped addresses: ::ffff:127.0.0.1 and the hex form ::ffff:7f00:1
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return blockedIPv4(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return blockedIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

/** Whether an IP literal (as returned by URL.hostname or dns.lookup) is loopback/local. */
export function isBlockedAddress(address) {
  if (typeof address !== "string") return false;
  let a = address.trim().toLowerCase();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
  const family = net.isIP(a);
  if (family === 4) return blockedIPv4(a);
  if (family === 6) return blockedIPv6(a);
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
  return isBlockedAddress(bare);
}

const dnsCache = new Map();
const DNS_TTL_MS = 10_000;

/**
 * DNS-aware check: resolves a hostname and blocks it when any address is
 * loopback/link-local (catches localtest.me, lvh.me, 0, ::ffff:127.0.0.1, ...).
 * Results are cached briefly to keep per-request cost low.
 */
export async function isBlockedHostResolved(host, { lookup = dns.lookup } = {}) {
  const bare = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare) return false;
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (net.isIP(bare)) return isBlockedAddress(bare);
  const now = Date.now();
  const cached = dnsCache.get(bare);
  if (cached && now - cached.at < DNS_TTL_MS) return cached.blocked;
  let blocked = false;
  try {
    const results = await lookup(bare, { all: true, verbatim: true });
    const list = Array.isArray(results) ? results : [results];
    blocked = list.some((r) => isBlockedAddress(r && r.address ? r.address : r));
  } catch {
    blocked = false;
  }
  dnsCache.set(bare, { at: now, blocked });
  if (dnsCache.size > 500) dnsCache.clear();
  return blocked;
}

export async function isBlockedUrlResolved(rawUrl, opts) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (isBlockedScheme(rawUrl)) return true;
  if (isBlockedUrl(rawUrl)) return true;
  const bare = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare || net.isIP(bare)) return false;
  return isBlockedHostResolved(bare, opts);
}

export function fetchPatterns() {
  // Intercept all web traffic so DNS-resolved loopback hosts can be refused;
  // literal patterns are still enforced by Network.setBlockedURLs.
  return [
    { urlPattern: "http://*", requestStage: "Request" },
    { urlPattern: "https://*", requestStage: "Request" },
    { urlPattern: "ws://*", requestStage: "Request" },
    { urlPattern: "wss://*", requestStage: "Request" },
  ];
}
