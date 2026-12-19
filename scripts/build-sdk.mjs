#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cpSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EGO_LITE_COMMIT = "aa6659cf86bb3e0e16625baa1d5785bbad0e38f5";
export const EGO_LITE_URL = "https://github.com/citrolabs/ego-lite.git";

const here = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.resolve(here, "../vendor");
const cloneDir = path.join(vendorDir, "ego-lite");
const pkgDir = path.join(cloneDir, "package", "ego-browser");
const outDir = path.join(vendorDir, "ego-sdk");
const git = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";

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
  const license = path.join(cloneDir, "LICENSE");
  if (!existsSync(license)) throw new Error(`ego-lite LICENSE missing: ${license}`);
  cpSync(license, path.join(outDir, "LICENSE"));
  if (patchFiles.length > 0) {
    writeFileSync(
      path.join(outDir, "PATCHES.txt"),
      `ego-lite ${EGO_LITE_COMMIT} with local patches applied by scripts/build-sdk.mjs:\n${patchFiles.map((f) => `- patches/${f}`).join("\n")}\n`,
    );
  }

  const bundle = path.join(outDir, "index.js");
  const guide = path.join(outDir, "ego-browser", "SKILL.md");
  if (!existsSync(bundle) || statSync(bundle).size <= 100000) {
    throw new Error(`SDK bundle missing or too small: ${bundle}`);
  }
  if (!existsSync(guide)) throw new Error(`guide missing: ${guide}`);
  console.log(`ego-sdk ready: ${bundle} (${statSync(bundle).size} bytes)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message || String(error));
    process.exit(1);
  });
}
