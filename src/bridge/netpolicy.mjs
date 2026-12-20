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

/** Expand an IPv6 literal (any `::` compression, dotted IPv4 tail) to 8 hextets. */
function expandIPv6(ip) {
  let s = String(ip).toLowerCase();
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (dotted) {
    const o = dotted.slice(1).map(Number);
    if (o.some((n) => n > 255)) return null;
    s = `${s.slice(0, dotted.index)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? null : nums;
}

function blockedIPv6(ip) {
  const g = expandIPv6(ip);
  if (!g) return false;
  // :: and ::1 (any expansion, e.g. 0:0:0:0:0:0:0:1)
  if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
  // fd00:ec2::254 (AWS/Eucalyptus metadata)
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x254) {
    return true;
  }
  // M6: link-local fe80::/10 (fe80–febf), not just the literal "fe80:" prefix.
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // M6: IPv4-mapped ::ffff:a.b.c.d in any expanded spelling
  // (e.g. 0:0:0:0:0:ffff:127.0.0.1 or ::ffff:7f00:1).
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return blockedIPv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  // Deprecated IPv4-compatible ::a.b.c.d — still routes to the embedded IPv4.
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return blockedIPv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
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
  // M6: "localhost." (trailing dot) is the same DNS name as "localhost".
  const bare = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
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
  const bare = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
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
    // M6: fail closed on DNS errors. A name we cannot resolve cannot be shown
    // to be safe; a proxy/DNS-rebinding setup must not use a lookup failure to
    // slip a loopback alias past the policy check.
    blocked = true;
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
  const bare = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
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
