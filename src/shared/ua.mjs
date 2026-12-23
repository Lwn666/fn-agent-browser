// User-Agent + optional device-emulation presets shared by the bridge, the
// gateway API, the phone UI and the bundled docs.
//
// Each preset describes:
//   userAgent/platform/metadata  -> Emulation.setUserAgentOverride
//   viewport {width,height,dsf,mobile,touch} -> setDeviceMetricsOverride +
//       setTouchEmulationEnabled (or cleared when switching back to default)
//
// "default" clears both overrides. A custom UA (preset "custom") can supply
// its own userAgent and optional platform/acceptLanguage; control characters
// are rejected by validateCustomUa below.
export const UA_PRESETS = [
  {
    id: "default",
    label: "默认（恢复 Chrome 默认，不模拟设备）",
    userAgent: "",
    platform: "",
    viewport: null,
    aliases: ["auto"],
  },
  {
    id: "desktop-chrome",
    label: "桌面端 · Windows Chrome",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    platform: "Win32",
    viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, touch: false },
    metadata: true,
    aliases: ["desktop", "windows", "windows-chrome"],
  },
  {
    id: "macos-chrome",
    label: "桌面端 · macOS Chrome",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    platform: "MacIntel",
    viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, touch: false },
    metadata: true,
    aliases: ["macos"],
  },
  {
    id: "linux-chrome",
    label: "桌面端 · Linux Chrome",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
    viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, touch: false },
    metadata: true,
    aliases: ["linux"],
  },
  {
    id: "desktop-safari",
    label: "桌面端 · macOS Safari",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
    platform: "MacIntel",
    viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, touch: false },
    aliases: ["safari"],
  },
  {
    id: "android-chrome",
    label: "移动端 · Android Chrome（412×915）",
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, touch: true },
    metadata: true,
    aliases: ["android"],
  },
  {
    id: "mobile",
    label: "移动端 · 通用 Mobile Chrome（412×915）",
    userAgent: "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, touch: true },
    metadata: true,
  },
  {
    id: "ios-safari",
    label: "移动端 · iPhone Safari（390×844）",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true },
    aliases: ["ios"],
  },
  {
    id: "ipad-safari",
    label: "平板端 · iPad Safari（820×1180）",
    userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    platform: "iPad",
    viewport: { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true, touch: true },
    aliases: ["ipad"],
  },
];

export const UA_CANONICAL_IDS = UA_PRESETS.map((p) => p.id);
const BY_ID = new Map();
for (const p of UA_PRESETS) {
  BY_ID.set(p.id, p);
  for (const alias of p.aliases || []) BY_ID.set(alias, p);
}
export const DEFAULT_UA_PROFILE = "default";
export const MAX_UA_LENGTH = 512;
export const DEFAULT_ACCEPT_LANGUAGE = "zh-CN,zh,en-US,en";

// F-3: CDP's acceptLanguage wants a plain comma-separated language list; q-values
// leak into navigator.languages and duplicate in the wire header.
export function normalizeAcceptLanguage(value, fallback = DEFAULT_ACCEPT_LANGUAGE) {
  const raw = typeof value === "string" && value.trim() ? value : fallback;
  const tags = raw.split(",").map((part) => part.split(";")[0].trim()).filter(Boolean);
  return tags.length ? tags.join(",") : fallback;
}

export function uaPreset(id) {
  return BY_ID.get(typeof id === "string" ? id.trim().toLowerCase() : "") || null;
}

export function isKnownUaProfile(id) {
  return BY_ID.has(typeof id === "string" ? id.trim().toLowerCase() : "");
}

export function isCustomUaProfile(id) {
  return typeof id === "string" && id.trim().toLowerCase() === "custom";
}

/** Public list for gateway state / UI / bridgeInfo (canonical presets only). */
export function uaPresetList() {
  return UA_PRESETS.map(({ id, label, userAgent, platform, viewport }) => ({ id, label, userAgent, platform, viewport }));
}

/**
 * Validate a custom UA string: no CR/LF/control characters, bounded length.
 * Returns { ok: true, userAgent } or { ok: false, message }.
 */
export function validateCustomUa(value) {
  if (typeof value !== "string" || !value.trim()) return { ok: false, message: "custom user-agent must be a non-empty string" };
  if (value.length > MAX_UA_LENGTH) return { ok: false, message: `custom user-agent must be at most ${MAX_UA_LENGTH} characters` };
  // Reject C0 control chars, DEL and other Unicode line/control separators.
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return { ok: false, message: "custom user-agent must not contain control characters or newlines" };
  return { ok: true, userAgent: value.trim() };
}

/** Resolve a user-facing preset/alias name; returns canonical preset or null. */
export function resolveUaPreset(id) {
  const p = uaPreset(id);
  return p || null;
}

function metadataFor(preset) {
  const vp = preset.viewport || {};
  const platformName =
    preset.platform === "Win32" ? "Windows" :
    preset.platform === "MacIntel" ? "macOS" :
    preset.platform === "Linux x86_64" ? "Linux" : "Android";
  return {
    brands: [
      { brand: "Not?A_Brand", version: "99" },
      { brand: "Chromium", version: "159" },
      { brand: "Google Chrome", version: "159" },
    ],
    fullVersionList: [
      { brand: "Not?A_Brand", version: "99.0.0.0" },
      { brand: "Chromium", version: "159.0.8154.112" },
      { brand: "Google Chrome", version: "159.0.8154.112" },
    ],
    fullVersion: "159.0.8154.112",
    platform: platformName,
    platformVersion: vp.mobile ? "14.0.0" : "10.0.0",
    architecture: vp.mobile ? "arm" : "x86",
    model: vp.mobile ? "Mobile" : "",
    mobile: !!vp.mobile,
    bitness: vp.mobile ? "" : "64",
    wow64: false,
  };
}

/**
 * Build the effective config for a space/agent call.
 * input: { preset, userAgent?, platform?, acceptLanguage?, applyViewport?, viewport? }
 * Returns { ok, config } or { ok:false, message }.
 */
export function buildUaConfig(input) {
  const raw = input && typeof input === "object" ? input : {};
  let id = typeof raw.preset === "string" ? raw.preset.trim().toLowerCase() : "";
  if (!id) id = typeof raw.userAgent === "string" && raw.userAgent ? "custom" : DEFAULT_UA_PROFILE;
  if (id !== "custom" && typeof raw.userAgent === "string" && raw.userAgent.trim()) {
    return { ok: false, message: "preset and custom userAgent cannot be combined" };
  }
  if (id === "custom") {
    const checked = validateCustomUa(raw.userAgent);
    if (!checked.ok) return { ok: false, message: checked.message };
    const rawPlatform = typeof raw.platform === "string" ? raw.platform : "";
    if (rawPlatform && /[\u0000-\u001f\u007f\u2028\u2029]/.test(rawPlatform)) {
      return { ok: false, message: "platform must not contain control characters or newlines" };
    }
    const platform = rawPlatform.trim();
    if (platform.length > 64) return { ok: false, message: "platform must be at most 64 characters" };
    const acceptLanguage = normalizeAcceptLanguage(typeof raw.acceptLanguage === "string" ? raw.acceptLanguage.slice(0, 128) : "");
    let customViewport = null;
    if (raw.viewport && typeof raw.viewport === "object" && !Array.isArray(raw.viewport)) {
      const v = raw.viewport;
      const w = Number(v.width), h = Number(v.height), dsf = Number(v.deviceScaleFactor ?? 1);
      if (!Number.isInteger(w) || w <= 0 || w > 8192 || !Number.isInteger(h) || h <= 0 || h > 8192 || !Number.isFinite(dsf) || dsf <= 0 || dsf > 8) {
        return { ok: false, message: "viewport needs width/height 1..8192 and deviceScaleFactor 0..8" };
      }
      customViewport = { width: w, height: h, deviceScaleFactor: dsf, mobile: v.mobile !== false, touch: v.touch !== false };
    }
    return {
      ok: true,
      config: {
        preset: "custom",
        label: "自定义 UA",
        userAgent: checked.userAgent,
        platform: platform.slice(0, 128),
        acceptLanguage,
        applyViewport: raw.applyViewport !== false,
        viewport: customViewport,
      },
    };
  }
  const preset = resolveUaPreset(id);
  if (!preset) return { ok: false, message: `unknown user-agent preset: ${raw.preset}` };
  let viewport = preset.viewport ? { ...preset.viewport } : null;
  if (raw.viewport && typeof raw.viewport === "object" && !Array.isArray(raw.viewport)) {
    const v = raw.viewport;
    const w = Number(v.width), h = Number(v.height), dsf = Number(v.deviceScaleFactor ?? viewport?.deviceScaleFactor ?? 1);
    if (!Number.isInteger(w) || w <= 0 || w > 8192 || !Number.isInteger(h) || h <= 0 || h > 8192 || !Number.isFinite(dsf) || dsf <= 0 || dsf > 8) {
      return { ok: false, message: "viewport needs width/height 1..8192 and deviceScaleFactor 0..8" };
    }
    viewport = { width: w, height: h, deviceScaleFactor: dsf, mobile: v.mobile !== false, touch: v.mobile !== false };
  }
  const acceptLanguage = normalizeAcceptLanguage(typeof raw.acceptLanguage === "string" ? raw.acceptLanguage.slice(0, 128) : "");
  return {
    ok: true,
    config: {
      preset: preset.id,
      label: preset.label,
      userAgent: preset.userAgent,
      platform: preset.platform || "",
      acceptLanguage,
      applyViewport: raw.applyViewport !== false,
      viewport,
      metadata: preset.metadata ? metadataFor(preset) : null,
    },
  };
}

/** Emulation.setUserAgentOverride params for a resolved config. */
export function uaOverrideParams(config) {
  const cfg = config && typeof config === "object" ? config : buildUaConfig({ preset: DEFAULT_UA_PROFILE }).config;
  const params = {
    userAgent: cfg.userAgent || "",
    acceptLanguage: normalizeAcceptLanguage(cfg.acceptLanguage),
  };
  if (cfg.platform) params.platform = cfg.platform;
  if (cfg.metadata) params.userAgentMetadata = cfg.metadata;
  return params;
}

/** Public summary of a config for space descriptions / bridgeInfo. */
export function uaConfigSummary(config) {
  const cfg = config || buildUaConfig({ preset: DEFAULT_UA_PROFILE }).config;
  return {
    preset: cfg.preset,
    label: cfg.label,
    userAgent: cfg.userAgent,
    platform: cfg.platform,
    acceptLanguage: cfg.acceptLanguage,
    applyViewport: cfg.applyViewport !== false,
    viewport: cfg.viewport ? { ...cfg.viewport } : null,
  };
}
