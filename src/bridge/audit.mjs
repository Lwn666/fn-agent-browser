import { appendFileSync, chmodSync, renameSync, statSync } from "node:fs";
import { localIso } from "../shared/time.mjs";

const MAX_BYTES = 4 * 1024 * 1024;
const KEEP = 300;

export function createAuditLog({ file, maxBytes = MAX_BYTES, keep = KEEP }) {
  const recent = [];

  function rotate() {
    try {
      const size = statSync(file).size;
      if (size < maxBytes) return;
      renameSync(file, `${file}.1`);
    } catch {
      // no file yet
    }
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
      rotate();
      appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      try { chmodSync(file, 0o600); } catch { /* ignore */ }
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
