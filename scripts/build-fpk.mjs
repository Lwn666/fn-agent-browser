#!/usr/bin/env node
// Build the installable fn-agent-browser fpk (unsigned, local install).
// Staging layout mirrors the installed app directory:
//   app/{bin,cmd? no,ui,www,src,vendor}
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, renameSync, existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(root, ".build", "fpk");
const dist = path.join(root, "dist");

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function copyDir(src, dst, { hardlink = false, filter = null } = {}) {
  if (hardlink) {
    run("cp", ["-al", src, dst]);
  } else {
    cpSync(src, dst, filter ? { recursive: true, filter } : { recursive: true });
  }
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

function main() {
  const manifest = readFileSync(path.join(root, "fpk/manifest"), "utf8");
  const version = (manifest.match(/^version\s*=\s*(\S+)/m) || [])[1] || "0.0.0";

  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  cpSync(path.join(root, "fpk/manifest"), path.join(stage, "manifest"));
  for (const name of readdirSync(path.join(root, "fpk"))) {
    if (name === "manifest" || name === "cmd" || name === "config" || name === "bin" || name === "app") continue;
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
  copyDir(path.join(root, "vendor/chromium"), path.join(app, "vendor/chromium"), { hardlink: true });
  trimChromium(path.join(app, "vendor/chromium"));

  run("chmod", ["-R", "a+rX", path.join(app, "vendor"), path.join(app, "src"), path.join(app, "www"), path.join(app, "bin")]);
  run("chmod", ["+x", path.join(app, "bin/fn-agent-browser"), path.join(app, "src/fpk/peercred-proxy.py")]);

  run("fnpack", ["build", "-d", stage, "--nosign"], { cwd: root });
  mkdirSync(dist, { recursive: true });
  const out = path.join(root, "fn-agent-browser.fpk");
  const target = path.join(dist, `fn-agent-browser-${version}.fpk`);
  renameSync(out, target);
  const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  console.log(`built ${target} (${mb(statSync(target).size)}; app payload ${mb(dirSize(app))})`);
}

main();
