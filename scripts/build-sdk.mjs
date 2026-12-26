#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EGO_LITE_COMMIT = "aa6659cf86bb3e0e16625baa1d5785bbad0e38f5";
export const EGO_LITE_URL = "https://github.com/citrolabs/ego-lite.git";

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, "..");
const vendorDir = path.resolve(here, "../vendor");
const cloneDir = path.join(vendorDir, "ego-lite");
const pkgDir = path.join(cloneDir, "package", "ego-browser");
const outDir = path.join(vendorDir, "ego-sdk");
const git = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeSdkNotices({ targetDir, patchesDir, patchFiles, pkgRoot, repoRoot }) {
  const license = path.join(cloneDir, "LICENSE");
  if (!existsSync(license)) throw new Error(`ego-lite LICENSE missing: ${license}`);
  cpSync(license, path.join(targetDir, "LICENSE"));

  const acornDir = path.join(pkgRoot, "node_modules", "acorn");
  const acornPkgPath = path.join(acornDir, "package.json");
  const acornLicense = path.join(acornDir, "LICENSE");
  const acornAuthors = path.join(repoRoot, "licenses", "acorn-AUTHORS");
  if (!existsSync(acornPkgPath)) throw new Error(`acorn package.json missing: ${acornPkgPath}`);
  if (!existsSync(acornLicense)) throw new Error(`acorn LICENSE missing: ${acornLicense}`);
  if (!existsSync(acornAuthors)) throw new Error(`acorn AUTHORS missing: ${acornAuthors}`);
  const acornVersion = JSON.parse(readFileSync(acornPkgPath, "utf8")).version;
  cpSync(acornLicense, path.join(targetDir, "acorn-LICENSE"));
  cpSync(acornAuthors, path.join(targetDir, "acorn-AUTHORS"));

  const lines = [
    `Upstream: ${EGO_LITE_URL}`,
    `Pinned commit: ${EGO_LITE_COMMIT} (v2.3.0 release PR #892)`,
    `Upstream license: MIT — Copyright (c) 2026 CitroLabs (see LICENSE)`,
    `Modifications: Modified by fn-agent-browser (Lwn666) via local patches applied by scripts/build-sdk.mjs.`,
    `Bundled runtime dependency: acorn ${acornVersion} — MIT, Copyright (C) 2012-2022 by various contributors (see acorn-LICENSE and acorn-AUTHORS).`,
    `Notice: index.js is rolled up without an ego-lite top-level banner; always distribute index.js together with LICENSE, PATCHES.txt, acorn-LICENSE, and acorn-AUTHORS.`,
    ``,
    `Applied patches (${patchFiles.length}):`,
    ...patchFiles.map((f) => `- patches/${f} (sha256: ${sha256File(path.join(patchesDir, f))})`),
    ``,
  ];
  writeFileSync(path.join(targetDir, "PATCHES.txt"), lines.join("\n"));
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function head() {
  return execFileSync(git, ["-C", cloneDir, "rev-parse", "HEAD"]).toString().trim();
}

async function main() {
  if (!existsSync(path.join(cloneDir, ".git"))) {
    run(git, ["clone", EGO_LITE_URL, cloneDir]);
  }
  if (head() !== EGO_LITE_COMMIT) {
    run(git, ["-C", cloneDir, "fetch", "--depth", "1", "origin", EGO_LITE_COMMIT]);
    run(git, ["-C", cloneDir, "checkout", "--detach", EGO_LITE_COMMIT]);
  }
  if (head() !== EGO_LITE_COMMIT) {
    throw new Error(`ego-lite is at ${head()}, expected ${EGO_LITE_COMMIT}`);
  }

  const patchesDir = path.resolve(here, "../patches");
  const patchFiles = existsSync(patchesDir)
    ? readdirSync(patchesDir).filter((f) => f.endsWith(".patch")).sort()
    : [];
  // Always apply patches to a clean checkout of the pinned commit: later
  // patches edit lines introduced by earlier ones, so a reverse-check cannot
  // reliably tell whether a patch is already applied.
  run(git, ["-C", cloneDir, "checkout", "--force", EGO_LITE_COMMIT]);
  for (const file of patchFiles) {
    run(git, ["-C", cloneDir, "apply", path.join(patchesDir, file)]);
  }

  const nodeDir = path.dirname(process.execPath);
  const env = { ...process.env, PATH: `${nodeDir}:/usr/bin:${process.env.PATH || ""}` };
  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: pkgDir, env });
  run(process.execPath, ["scripts/build.mjs"], { cwd: pkgDir, env });

  const built = path.join(pkgDir, "dist", "out");
  rmSync(outDir, { recursive: true, force: true });
  cpSync(built, outDir, { recursive: true });
  writeSdkNotices({ targetDir: outDir, patchesDir, patchFiles, pkgRoot: pkgDir, repoRoot: rootDir });

  const bundle = path.join(outDir, "index.js");
  const guide = path.join(outDir, "ego-browser", "SKILL.md");
  if (!existsSync(bundle) || statSync(bundle).size <= 100000) {
    throw new Error(`SDK bundle missing or too small: ${bundle}`);
  }
  if (!existsSync(guide)) throw new Error(`guide missing: ${guide}`);
  console.log(`ego-sdk ready: ${bundle} (${statSync(bundle).size} bytes)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--notices-only")) {
    const patchesDir = path.resolve(here, "../patches");
    const patchFiles = existsSync(patchesDir)
      ? readdirSync(patchesDir).filter((f) => f.endsWith(".patch")).sort()
      : [];
    writeSdkNotices({ targetDir: outDir, patchesDir, patchFiles, pkgRoot: pkgDir, repoRoot: rootDir });
    console.log(`ego-sdk notices updated: ${outDir}`);
  } else {
    main().catch((error) => {
      console.error(error.message || String(error));
      process.exit(1);
    });
  }
}
