// User-Agent presets shared by the bridge, the gateway API, the phone UI and
// the bundled docs. A preset only describes what navigator.userAgent/platform
// reports; it does not change cookies or the network policy.
export const UA_PRESETS = [
  {
    id: "auto",
    label: "默认（不改 UA）",
    userAgent: "",
    platform: "",
    mobile: false,
  },
  {
    id: "desktop",
    label: "桌面端 · Windows Chrome",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    platform: "Win32",
    mobile: false,
    metadata: true,
  },
  {
    id: "macos",
    label: "桌面端 · macOS Chrome",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    platform: "MacIntel",
    mobile: false,
    metadata: true,
  },
  {
    id: "linux",
    label: "桌面端 · Linux Chrome",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
    mobile: false,
    metadata: true,
  },
  {
    id: "android",
    label: "移动端 · Android Chrome",
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    mobile: true,
    metadata: true,
  },
  {
    id: "mobile",
    label: "移动端 · 通用 Mobile Chrome",
    userAgent: "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    mobile: true,
    metadata: true,
  },
  {
    id: "ios",
    label: "移动端 · iPhone Safari",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    mobile: true,
  },
  {
    id: "ipad",
    label: "平板端 · iPad Safari",
    userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    platform: "iPad",
    mobile: true,
  },
];

const BY_ID = new Map(UA_PRESETS.map((p) => [p.id, p]));
export const DEFAULT_UA_PROFILE = "auto";

export function uaPreset(id) {
  return BY_ID.get(typeof id === "string" ? id : "") || null;
}

export function isKnownUaProfile(id) {
  return BY_ID.has(id);
}

/** Public list for the gateway state response / UI / bridgeInfo. */
export function uaPresetList() {
  return UA_PRESETS.map(({ id, label, userAgent, platform, mobile }) => ({ id, label, userAgent, platform, mobile }));
}

/**
 * Build Emulation.setUserAgentOverride params for a preset. "auto" clears any
 * override by sending an empty userAgent string, which is what CDP documents
 * for reverting to the browser default.
 */
export function uaOverrideParams(id) {
  const preset = uaPreset(id) || uaPreset(DEFAULT_UA_PROFILE);
  const params = {
    userAgent: preset.userAgent || "",
    acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
  };
  if (preset.platform) params.platform = preset.platform;
  if (preset.metadata) {
    params.userAgentMetadata = {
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
      platform: preset.platform === "Win32" ? "Windows" : preset.platform === "MacIntel" ? "macOS" : preset.platform === "Linux x86_64" ? "Linux" : "Android",
      platformVersion: preset.mobile ? "14.0.0" : "10.0.0",
      architecture: preset.mobile ? "arm" : "x86",
      model: preset.mobile ? (preset.id === "android" ? "Pixel 8" : "Mobile") : "",
      mobile: !!preset.mobile,
      bitness: preset.mobile ? "" : "64",
      wow64: false,
    };
  }
  return params;
}
