import { randomUUID } from "node:crypto";
import { addressUrl } from "./viewer.mjs";

const sensitivePath = /auth|token|login|logout|passwd|password|session|reset|secret|callback|invite|verify|share|sign[-_]?(?:in|out)|api[-_]?key|confirm|checkout|revoke|unsubscribe|activate|redirect|delete|otp|credential/i;
const limits = new Map([["history", 200], ["favorites", 120], ["shortcuts", 12]]);

export function savedAddress(raw) {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  const href = addressUrl(raw);
  if (!href) return null;
  const url = new URL(href);
  url.search = url.hash = "";
  // Reject opaque identifiers, encoded paths and common authentication/share routes.
  if (url.href.length > 512 || sensitivePath.test(url.pathname) ||
      /[^a-z0-9._~/-]|[a-z0-9_-]{20}|\d{7}/i.test(url.pathname)) return null;
  return url.href;
}

export function changeLibrary(previous, body) {
  const data = previous || { favorites: [], shortcuts: [], history: [] };
  const { action, list, id } = body;
  if (action === "read") return data;
  if (!limits.has(list)) throw Error("无效列表");
  const items = data[list];
  const rest = items.filter(item => item.id !== id);
  if (action === "clear" && list === "history") return { ...data, history: [] };
  if (id !== undefined && rest.length === items.length) throw Error("条目已变化，请重新打开");
  if (action === "delete" && id) return { ...data, [list]: rest };
  const url = savedAddress(body.url);
  if (action === "visit" && list === "history") {
    if (!url || items[0]?.url === url) return data;
    const entry = { id: randomUUID(), url, at: Date.now() };
    return { ...data, history: [entry, ...items.filter(item => item.url !== url)].slice(0, limits.get(list)) };
  }
  if (action !== "save" || list === "history") throw Error("无效操作");
  if (!url) throw Error("请输入 HTTP(S) 网址，避免凭据、敏感或复杂路径");
  if (rest.some(item => item.url === url)) throw Error("网址已存在");
  if (rest.length >= limits.get(list)) throw Error("已达到上限 " + limits.get(list));
  const name = typeof body.name === "string" && body.name.trim().slice(0, 60) || new URL(url).host;
  const entry = { id: id || randomUUID(), name, url };
  return { ...data, [list]: id ? items.map(item => item.id === id ? entry : item) : [entry, ...items] };
}
