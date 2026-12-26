#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createWriteStream, readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const CHROMIUM_VERSION = "159.0.8154.112";
export const ZIP_BYTES = 209036698;
export const CHROME_SHA256 = "24768d3628534b47574b567b2c08b74ccf8ee00a13c60bc1ad5937a47e609467";
const ZIP_URL = `https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/linux64/chrome-linux64.zip`;

const here = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.resolve(here, "../vendor");
const chromiumDir = path.join(vendorDir, "chromium");
const binaryPath = path.join(chromiumDir, "chrome");

function fileSha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function binaryVersion() {
  try {
    return execFileSync(binaryPath, ["--version"]).toString();
  } catch {
    return "";
  }
}

async function main() {
  if (binaryVersion().includes(CHROMIUM_VERSION)) {
    const actualSha = fileSha256(binaryPath);
    if (actualSha !== CHROME_SHA256) {
      throw new Error(`chrome sha256 mismatch: ${actualSha}, expected ${CHROME_SHA256}`);
    }
    console.log(`${binaryPath} — ${binaryVersion().trim()} (sha256 ok)`);
    return;
  }

  await mkdir(vendorDir, { recursive: true });
  const zipPath = path.join(vendorDir, "chromium.zip.tmp");
  const res = await fetch(ZIP_URL);
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(zipPath));
  const size = (await stat(zipPath)).size;
  if (size !== ZIP_BYTES) {
    await rm(zipPath, { force: true });
    throw new Error(`unexpected zip size: ${size}, expected ${ZIP_BYTES}`);
  }

  execFileSync("/usr/bin/unzip", ["-q", "-o", zipPath, "-d", vendorDir], { stdio: "inherit" });
  await rm(zipPath, { force: true });
  await rm(chromiumDir, { recursive: true, force: true });
  await rename(path.join(vendorDir, "chrome-linux64"), chromiumDir);
  await chmod(binaryPath, 0o755);

  const version = binaryVersion();
  if (!version.includes(CHROMIUM_VERSION)) {
    throw new Error(`version check failed, got: ${JSON.stringify(version)}`);
  }
  const actualSha = fileSha256(binaryPath);
  if (actualSha !== CHROME_SHA256) {
    throw new Error(`chrome sha256 mismatch: ${actualSha}, expected ${CHROME_SHA256}`);
  }
  console.log(`${binaryPath} — ${version.trim()} (sha256 ok)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message || String(error));
    process.exit(1);
  });
}
