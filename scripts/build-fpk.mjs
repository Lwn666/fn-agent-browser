#!/usr/bin/env node
// Build the installable fn-agent-browser fpk (unsigned, local install).
// Staging layout mirrors the installed app directory:
//   app/{bin,cmd? no,ui,www,src,vendor}
import { checkPackage } from "./check-fpk.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync, lstatSync, cpSync, chmodSync, mkdirSync, readFileSync, rmSync, renameSync, existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHROMIUM_VERSION, CHROME_SHA256 } from "./fetch-chromium.mjs";
import { EGO_LITE_COMMIT } from "./build-sdk.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(root, ".build", "fpk");
const dist = path.join(root, "dist");
const TRIM_WEB_APP_SHA256 = "589e8d1dd5ffce5ac033b9aab54d61f72d39acab3373fc63eeef6d4ef89b65fd";
const STORE_BLOCKERS = [
  `Chrome for Testing ${CHROMIUM_VERSION} linux64 (Google LLC): redistribution permission for FPK bundling unverified; Google ToS restricts software distribution.`,
  "@trimjs/web-app 0.7.0 (fnOS/Trim): no license field, no LICENSE file, repository github.com/fygonas-labs/web-app inaccessible/private; redistribution terms unconfirmed.",
];

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function copyDir(src, dst, { filter = null } = {}) {
  cpSync(src, dst, filter ? { recursive: true, filter } : { recursive: true });
}

// Keep the package small: only the UI locales fnOS users need, and drop
// components a headless automation browser never uses.
const KEEP_LOCALES = new Set(["zh-CN.pak", "zh-TW.pak", "en-US.pak", "en-GB.pak"]);
const DROP_DIRS = ["WidevineCdm", "hyphen-data", "MEIPreload"];

function trimChromium(dir) {
  const locales = path.join(dir, "locales");
  if (existsSync(locales)) {
    for (const name of readdirSync(locales)) {
      if (!KEEP_LOCALES.has(name)) rmSync(path.join(locales, name), { force: true });
    }
  }
  for (const name of DROP_DIRS) {
    rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

function dirSize(dir) {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = statSync(p);
    total += st.isDirectory() ? dirSize(p) : st.size;
  }
  return total;
}

export function parseBuild(args, env = {}, warn = console.warn) {
  let mode = "debug";
  let modeSeen = false;
  // Same acceptance values as FNAB_STORE_CHECK (1/true); any other non-empty
  // value is a configuration error, not a silent "no".
  const riskEnv = env.FNAB_ACCEPT_REDISTRIBUTION_RISK ?? "";
  if (!["", "1", "true"].includes(riskEnv))
    throw new Error("Invalid FNAB_ACCEPT_REDISTRIBUTION_RISK (expected 1 or true)");
  let acceptRisk = ["1", "true"].includes(riskEnv);
  for (const arg of args) {
    if (arg === "--accept-redistribution-risk") {
      acceptRisk = true;
    } else if (!modeSeen && ["debug", "signed", "store"].includes(arg)) {
      mode = arg;
      modeSeen = true;
    } else {
      throw new Error("Usage: build-fpk.mjs [debug|signed|store] [--accept-redistribution-risk]");
    }
  }
  if (!["", "0", "1", "true", "false"].includes(env.FNAB_STORE_CHECK ?? ""))
    throw new Error("Invalid FNAB_STORE_CHECK");
  if (mode === "store" || ["1", "true"].includes(env.FNAB_STORE_CHECK)) {
    const notice = `Redistribution risk notice (${STORE_BLOCKERS.length} unconfirmed items):\n- ${STORE_BLOCKERS.join("\n- ")}\nSee docs/DISTRIBUTION.md`;
    if (!acceptRisk) {
      throw new Error(
        `${notice}\nRefusing to proceed without explicit risk acknowledgment. Re-run with --accept-redistribution-risk or FNAB_ACCEPT_REDISTRIBUTION_RISK=1.`,
      );
    }
    warn(`WARNING: Proceeding with explicit redistribution risk acknowledgment.\n${notice}`);
  }
  return mode;
}

// Signing/secret material must never enter package inputs, including
// backup forms (a.pem~, a.key-, "a.key ") and well-known secret filenames.
// Keep in sync with is_signing_material() in check-payload.py.
const SIGNING_EXT = /\.(key|pem|pfx|p12|crt|csr|der|p8|jks|keystore|cer|pkcs8|ppk|asc|gpg|pkcs12|p7b)(\.|$|[~\- ])/i;
const SIGNING_NAMES = new Set([
  "id_rsa", "id_ed25519", "id_ecdsa", "id_ecdsa_sk", "id_ed25519_sk", "id_xmss",
  "credentials", "credentials.json",
]);

export function isSigningMaterialName(name) {
  const lower = name.toLowerCase();
  const stripped = lower.replace(/[~\- ]+$/, "");
  if (SIGNING_NAMES.has(lower) || SIGNING_NAMES.has(stripped)) return true;
  if (stripped === ".env" || lower.startsWith(".env.")) return true;
  return SIGNING_EXT.test(name) || SIGNING_EXT.test(stripped);
}

// allowHardlinksIn lists relative subtrees exempt from the hardlink ban
// ("" exempts the whole tree). The build requires independent files throughout;
// signing-material and symlink checks also apply to any explicit exemptions.
export function checkInputs(dir, { allowHardlinksIn = [] } = {}) {
  if (!lstatSync(dir).isDirectory()) throw new Error("Unsafe package directory");
  const exempt = allowHardlinksIn.map(p => p.replace(/\/+$/, ""));
  const walk = (current, rel) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const childRel = rel ? rel + "/" + entry.name : entry.name;
      if ((!entry.isFile() && !entry.isDirectory()) || isSigningMaterialName(entry.name))
        throw new Error("Links and signing material forbidden in package inputs: " + childRel);
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), childRel);
      } else if (!exempt.some(p => p === "" || childRel === p || childRel.startsWith(p + "/")) &&
          lstatSync(path.join(current, entry.name)).nlink > 1) {
        throw new Error("Hard-linked file forbidden in package inputs: " + childRel);
      }
    }
  };
  walk(dir, "");
}

// Root package inputs are read directly during the build; require plain
// regular files so a FIFO/device/link cannot hang or redirect the build.
// .build/credits.html is generated when absent, so it is only checked when
// present.
export function checkRootInputFiles(dir) {
  for (const name of ["fnab-mcp.mjs", "LICENSE", "README.md", "BUILD.md"]) {
    let st;
    try { st = lstatSync(path.join(dir, name)); }
    catch { throw new Error("Missing package input file: " + name); }
    if (!st.isFile()) throw new Error("Package input must be a regular file: " + name);
    if (st.nlink > 1) throw new Error("Hard-linked file forbidden in package inputs: " + name);
  }
  let credits = null;
  try { credits = lstatSync(path.join(dir, ".build/credits.html")); } catch { /* generated later */ }
  if (credits && !credits.isFile())
    throw new Error("Package input must be a regular file: .build/credits.html");
  if (credits && credits.nlink > 1)
    throw new Error("Hard-linked file forbidden in package inputs: .build/credits.html");
}

// Normalize staged FPK permissions so a 0700 source clone or umask 0077 build
// cannot leave public files/dirs (version.txt, app/ui, app/skill, config, etc.)
// unreadable to non-owner users such as CLI --version callers.
function isExecutableStagePath(rel) {
  if (rel.startsWith("cmd/") || rel.startsWith("app/bin/")) return true;
  if (rel === "app/src/fpk/peercred-proxy.py") return true;
  if (rel.endsWith(".sh")) return true;
  if (rel.startsWith("app/vendor/chromium/")) {
    const base = path.posix.basename(rel);
    if (["chrome", "chrome_crashpad_handler", "chrome_sandbox", "chrome-wrapper"].includes(base)) return true;
    if (/\.so(\.|$)/.test(base)) return true;
  }
  return false;
}

export function normalizeStagePermissions(stageDir) {
  const rootStat = lstatSync(stageDir);
  if (!rootStat.isDirectory()) throw new Error("Unsafe package stage directory");
  if ((rootStat.mode & 0o777) !== 0o755) chmodSync(stageDir, 0o755);
  const walk = (current, rel) => {
    for (const entry of readdirSync(current)) {
      if (isSigningMaterialName(entry))
        throw new Error("Signing material forbidden in package stage: " + (rel ? rel + "/" + entry : entry));
      const fullPath = path.join(current, entry);
      const childRel = rel ? rel + "/" + entry : entry;
      const st = lstatSync(fullPath);
      if (st.isDirectory()) {
        if ((st.mode & 0o777) !== 0o755) chmodSync(fullPath, 0o755);
        walk(fullPath, childRel);
      } else if (st.isFile()) {
        const targetMode = isExecutableStagePath(childRel) ? 0o755 : 0o644;
        // Skip redundant chmod on already-normalized files.
        if ((st.mode & 0o777) !== targetMode) chmodSync(fullPath, targetMode);
      } else {
        throw new Error("Unsafe entry in package stage: " + childRel);
      }
    }
  };
  walk(stageDir, "");
}

// build-sdk writes the bundled dependency notices beside index.js. Check the
// actual bundle's notices instead of a potentially unrelated npm checkout.
export function checkSdkNotices(dir) {
  const sdk = path.join(dir, "vendor/ego-sdk");
  const notices = readFileSync(path.join(sdk, "PATCHES.txt"), "utf8").split(/\r?\n/);
  if (!notices.some(line => line.startsWith(`Pinned commit: ${EGO_LITE_COMMIT} `)))
    throw new Error("SDK upstream commit mismatch; rebuild with build-sdk");
  const acornVersion = "8.17.0"; // Matches the reviewed npm integrity in THIRD-PARTY.md.
  const license = readFileSync(path.join(sdk, "acorn-LICENSE"));
  if (!notices.some(line => line.startsWith(`Bundled runtime dependency: acorn ${acornVersion} —`)) ||
      createHash("sha256").update(license).digest("hex") !== "76a876cf886ff9be2a8b5e2e86514fed06223c8c9f0c1e9ee9606e93841e00b7" ||
      !readFileSync(path.join(sdk, "acorn-AUTHORS")).equals(readFileSync(path.join(dir, "licenses/acorn-AUTHORS"))))
    throw new Error("Review Acorn version, integrity and license before packaging");
  const patches = readdirSync(path.join(dir, "patches")).filter(f => f.endsWith(".patch")).sort();
  const listed = notices.filter(line => line.startsWith("- patches/"));
  if (!patches.length || listed.length !== patches.length || patches.some((name, i) => {
    const digest = createHash("sha256").update(readFileSync(path.join(dir, "patches", name))).digest("hex");
    return listed[i] !== `- patches/${name} (sha256: ${digest})`;
  })) throw new Error("SDK patches differ from PATCHES.txt; rebuild with build-sdk");
  return { acornVersion, patchCount: patches.length };
}

function main() {
  const mode = parseBuild(process.argv.slice(2), process.env);
  for (const name of ["src", "web", "fpk", "vendor", "vendor/ego-sdk", "vendor/chromium", "skill",
    "fnab-mcp.mjs", "docs", "licenses", "LICENSE", "BUILD.md", "README.md", ".build", "patches"]) {
    if (lstatSync(path.join(root, name), { throwIfNoEntry:false })?.isSymbolicLink())
      throw new Error("Linked package input: " + name);
  }
  checkRootInputFiles(root);
  for (const dir of ["src", "web", "fpk", "vendor/ego-sdk", "vendor/chromium", "skill", "docs", "licenses", "patches"])
    checkInputs(path.join(root, dir));
  const { acornVersion, patchCount } = checkSdkNotices(root);
  if (lstatSync(path.join(root, ".build/credits.html"), { throwIfNoEntry:false })?.isSymbolicLink())
    throw new Error("Linked credits file");
  const manifest = readFileSync(path.join(root, "fpk/manifest"), "utf8");
  const version = (manifest.match(/^version\s*=\s*(\S+)/m) || [])[1] || "0.0.0";
  // C8: release hygiene — the changelog must start with this version and must
  // not repeat a version number.
  const changelog = (manifest.match(/^changelog\s*=\s*(.*)$/m) || [])[1] || "";
  const versions = changelog
    .split(/(?=\d+\.\d+\.\d+：)/)
    .map((part) => (part.match(/^(\d+\.\d+\.\d+)：/) || [])[1])
    .filter(Boolean);
  if (!versions.length || versions[0] !== version) {
    throw new Error(`manifest changelog must start with version ${version} (got ${versions[0] || "none"})`);
  }
  const dup = versions.find((v, i) => versions.indexOf(v) !== i);
  if (dup) throw new Error(`manifest changelog repeats version ${dup}`);

  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  cpSync(path.join(root, "fpk/manifest"), path.join(stage, "manifest"));
  for (const name of ["wizard", "ICON.PNG", "ICON_256.PNG"]) {
    const src = path.join(root, "fpk", name);
    if (statSync(src).isDirectory()) cpSync(src, path.join(stage, name), { recursive: true });
    else cpSync(src, path.join(stage, name));
  }
  cpSync(path.join(root, "fpk/config"), path.join(stage, "config"), { recursive: true });
  cpSync(path.join(root, "fpk/cmd"), path.join(stage, "cmd"), { recursive: true });

  const app = path.join(stage, "app");
  mkdirSync(app, { recursive: true });
  cpSync(path.join(root, "fpk/app/ui"), path.join(app, "ui"), { recursive: true });
  cpSync(path.join(root, "fpk/bin"), path.join(app, "bin"), { recursive: true });
  mkdirSync(path.join(app, "www"), { recursive: true });
  cpSync(path.join(root, "web"), path.join(app, "www"), { recursive: true });
  cpSync(path.join(root, "fnab-mcp.mjs"), path.join(app, "fnab-mcp.mjs"));
  writeFileSync(path.join(app, "version.txt"), `${version}\n`);
  mkdirSync(path.join(app, "skill"), { recursive: true });
  cpSync(path.join(root, "skill/SKILL.md"), path.join(app, "skill/SKILL.md"));
  copyDir(path.join(root, "src"), path.join(app, "src"), { filter: (src) => !src.includes("__pycache__") && !src.endsWith(".pyc") });
  copyDir(path.join(root, "vendor/ego-sdk"), path.join(app, "vendor/ego-sdk"));
  if (!existsSync(path.join(root, "vendor/chromium/chrome"))) {
    throw new Error("vendor/chromium/chrome missing; run npm run fetch-chromium first");
  }
  const sourceChromeSha = createHash("sha256").update(readFileSync(path.join(root, "vendor/chromium/chrome"))).digest("hex");
  if (sourceChromeSha !== CHROME_SHA256) {
    throw new Error(`Unreviewed vendor/chromium/chrome sha256: ${sourceChromeSha}, expected ${CHROME_SHA256}`);
  }
  // Staging normalizes permissions; hard links would chmod the source too.
  copyDir(path.join(root, "vendor/chromium"), path.join(app, "vendor/chromium"));
  trimChromium(path.join(app, "vendor/chromium"));
  if (existsSync(path.join(app, "vendor/chromium/WidevineCdm"))) {
    throw new Error("WidevineCdm must not be packaged in FPK (proprietary non-redistributable module)");
  }

  // C3/C4/D15: ship the project license, third-party notices, README and the
  // user-facing docs inside the package (the in-app help page references them).
  const licensesDir = path.join(app, "licenses");
  mkdirSync(licensesDir, { recursive: true });
  const copyRequired = (src, dst, label) => {
    if (!existsSync(src)) throw new Error(`Missing required compliance file (${label}): ${src}`);
    cpSync(src, dst);
  };
  copyRequired(path.join(root, "LICENSE"), path.join(licensesDir, "LICENSE"), "project LICENSE");
  copyRequired(path.join(root, "vendor/ego-sdk/LICENSE"), path.join(licensesDir, "ego-lite-LICENSE"), "ego-lite LICENSE");
  copyRequired(path.join(root, "vendor/ego-sdk/PATCHES.txt"), path.join(licensesDir, "ego-lite-PATCHES.txt"), "ego-lite PATCHES.txt");
  copyRequired(path.join(root, "vendor/chromium/ABOUT"), path.join(licensesDir, "CHROMIUM-ABOUT"), "Chromium ABOUT");
  const credits = path.join(root, ".build/credits.html");
  if (!existsSync(credits)) {
    const html = execFileSync(path.join(root, "vendor/chromium/chrome"), [
      "--headless", "--disable-gpu", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND",
      "--user-data-dir=" + path.join(root, ".build/credits-profile"), "--allow-chrome-scheme-url", "--dump-dom", "chrome://credits",
    ], { maxBuffer: 16 << 20, timeout: 30000 });
    writeFileSync(credits, html);
  }
  if (createHash("sha256").update(readFileSync(credits)).digest("hex") !== "891f6d36f91ee8930767d1b8f49cf580c44162c593cbf4c73928097996253235")
    throw new Error("Review Chrome credits before packaging");
  cpSync(credits, path.join(licensesDir, "CHROME-CREDITS.html"));
  copyRequired(path.join(root, "vendor/ego-sdk/acorn-LICENSE"), path.join(licensesDir, "acorn-LICENSE"), "Acorn LICENSE");
  copyRequired(path.join(root, "licenses/acorn-AUTHORS"), path.join(licensesDir, "acorn-AUTHORS"), "Acorn AUTHORS");
  const sha = (file) => createHash("sha256").update(readFileSync(path.join(app, file))).digest("hex");
  const chromeSha = sha("vendor/chromium/chrome");
  const sdkSha = sha("vendor/ego-sdk/index.js");
  const trimHash = sha("www/vendor/trim-web-app.js");
  if (trimHash !== TRIM_WEB_APP_SHA256) {
    throw new Error("Unreviewed trim-web-app.js: verify version and terms before packaging");
  }
  writeFileSync(
    path.join(licensesDir, "THIRD-PARTY.md"),
    [
      "# Third-party components",
      "",
      `- **ego-lite** (\`citrolabs/ego-lite\`) — MIT, Copyright (c) 2026 CitroLabs; pinned commit \`${EGO_LITE_COMMIT}\` (v2.3.0 release PR #892); ${patchCount} local patches listed in \`ego-lite-PATCHES.txt\` (and \`vendor/ego-sdk/PATCHES.txt\`). License: \`ego-lite-LICENSE\`.`,
      `  - SDK bundle \`vendor/ego-sdk/index.js\` SHA256: \`${sdkSha}\`.`,
      "  - Note: Rollup omits an ego-lite copyright banner inside `index.js`; always distribute `index.js` together with `ego-lite-LICENSE`, `ego-lite-PATCHES.txt`, `acorn-LICENSE`, and `acorn-AUTHORS`.",
      "  - Note: `vendor/ego-sdk/agent-skills/ego-browser/` retains upstream CitroLabs assets (`logo.png`, `composer-icon.png`) and desktop installer scripts (macOS/Windows, unused on fnOS). The separate closed-source ego lite desktop browser binary is NOT bundled and is NOT MIT-licensed.",
      `- **Acorn ${acornVersion}** (bundled in \`vendor/ego-sdk/index.js\`) — MIT, Copyright (C) 2012-2022 by various contributors (see \`acorn-AUTHORS\`). License: \`acorn-LICENSE\`. npm integrity: \`sha512-xRQbDb9BnwDafYNn6Vwl839DYVjqXYb1XVGtWAZ1kcDc6iwAL4hg3B1dZlRiuENFeO2H53gFG3in621AdERVAg==\`.`,
      `- **Google Chrome for Testing ${CHROMIUM_VERSION} (linux64)** — Google LLC. \`vendor/chromium/chrome\` SHA256: \`${chromeSha}\`.`,
      "  - `WidevineCdm/` is stripped before packaging; `product_logo_48.png` and `CHROMIUM-ABOUT` remain.",
      "  - Governed by Google Terms of Service (https://policies.google.com/terms) and Google Chrome and ChromeOS Additional Terms of Service (https://www.google.com/chrome/terms/, including AVC patent notice). Underlying open-source notices are at `chrome://credits` (offline copy: CHROME-CREDITS.html).",
      "  - **Status:** Redistribution permission has NOT been established; maintainer explicitly acknowledges residual risk pending vendor/store review.",
      `- **@trimjs/web-app 0.7.0** (\`www/vendor/trim-web-app.js\`) — fnOS/Trim web-app bridge. SHA256: \`${trimHash}\`; npm integrity: \`sha512-Kdn6g3tQU7oZK1Q6lUWcWuc5rMaRjCb+dkzyfXmhfx0GixheONt30+H+/H1XM6KN/eyZ2U1kJo+HI9CVdhoRSA==\`.`,
      "  - Package metadata declares no `license` field, ships no LICENSE file, and references inaccessible repository `github.com/fygonas-labs/web-app`.",
      "  - **Status:** Redistribution terms unconfirmed; maintainer explicitly acknowledges residual risk pending fnOS confirmation/review.",
      "",
      "The application's own code is MIT-licensed (Copyright (c) 2026 Lwn666); see `LICENSE`.",
      "See `docs/DISTRIBUTION.md` for full evidence, clause excerpts, uncertainties, and store blockers.",
      "",
    ].join("\n"),
  );
  cpSync(path.join(licensesDir, "THIRD-PARTY.md"), path.join(licensesDir, "NOTICE"));
  const docsDir = path.join(app, "docs");
  mkdirSync(docsDir, { recursive: true });
  cpSync(path.join(root, "BUILD.md"), path.join(docsDir, "BUILD.md"));
  cpSync(path.join(root, "README.md"), path.join(docsDir, "README.md"));
  for (const name of ["BETA.md", "QA.md", "RELEASE.md", "DISTRIBUTION.md", "6-mcp.md", "PRIVACY.md", "TERMS.md"]) {
    const src = path.join(root, "docs", name);
    copyRequired(src, path.join(docsDir, name), name);
  }

  normalizeStagePermissions(stage);

  checkInputs(stage);
  const outputDir = path.join(dist, mode);
  mkdirSync(outputDir, { recursive: true });
  const out = path.join(root, ".build/fn-agent-browser.fpk");
  rmSync(out, { force: true });
  const packMode = mode === "debug" ? "debug" : "signed";
  if (packMode === "signed") run("fnpack", ["cert", "status"]);
  run("fnpack", ["build", "-d", stage, ...(packMode === "debug" ? ["--nosign"] : [])], { cwd: path.dirname(out) });
  checkPackage(out, packMode);
  const suffix = mode === "debug" ? "unsigned-debug" : mode === "store" ? "store-signed" : "signed-local";
  const target = path.join(outputDir, `fn-agent-browser-${version}-${suffix}.fpk`);
  renameSync(out, target);
  if (mode === "debug") {
    console.warn("LOCAL DEBUG ONLY — unsigned package. See docs/DISTRIBUTION.md");
  } else {
    console.warn("WARNING: Redistribution risks remain unconfirmed; see docs/DISTRIBUTION.md.");
  }
  const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  console.log(`built ${target} (${mb(statSync(target).size)}; app payload ${mb(dirSize(app))})`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
