import os from "node:os";
import path from "node:path";

export function fnbHome() {
  return process.env.FNAB_HOME || path.join(os.homedir(), ".fn-agent-browser");
}

export function socketPath() {
  return process.env.FNAB_SOCKET || path.join(fnbHome(), "bridge.sock");
}

export function stateFile() {
  return path.join(fnbHome(), "state.json");
}

export function pidFile() {
  return path.join(fnbHome(), "bridge.pid");
}

export function chromeProfileDir() {
  return path.join(fnbHome(), "chrome-profile");
}
