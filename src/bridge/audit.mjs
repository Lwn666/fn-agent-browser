import { appendFileSync, chmodSync, renameSync, statSync } from "node:fs";
import { localIso } from "../shared/time.mjs";

const MAX_BYTES = 4 * 1024 * 1024;
const KEEP = 300;

export function createAuditLog({ file, maxBytes = MAX_BYTES, keep = KEEP }) {
  const recent = [];
  // C-7: avoid a statSync + chmodSync on every audited event. Track the byte
  // count in memory and only chmod once when the file is created.
  let bytes = null;
  let chmodded = false;

  function init() {
    if (bytes !== null) return;
    try {
      bytes = statSync(file).size;
      chmodded = true;
    } catch {
      bytes = 0;
    }
  }

  function rotate() {
    try {
      if (bytes < maxBytes) return;
      renameSync(file, `${file}.1`);
    } catch {
      // no file yet
    }
    bytes = 0;
    chmodded = true;
  }

  function write(entry) {
    const record = {
      at: localIso(),
      ...entry,
    };
    recent.push(record);
    if (recent.length > keep) recent.shift();
    if (!file) return record;
    try {
      init();
      rotate();
      const line = `${JSON.stringify(record)}\n`;
      appendFileSync(file, line, { mode: 0o600 });
      bytes += Buffer.byteLength(line, "utf8");
      if (!chmodded) {
        try { chmodSync(file, 0o600); } catch { /* ignore */ }
        chmodded = true;
      }
    } catch {
      // auditing must never break a call
    }
    return record;
  }

  return {
    record: write,
    recent(limit = 100) {
      return recent.slice(-limit);
    },
  };
}
