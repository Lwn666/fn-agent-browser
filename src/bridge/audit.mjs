import { appendFileSync, chmodSync, renameSync, statSync } from "node:fs";

const MAX_BYTES = 4 * 1024 * 1024;
const KEEP = 300;

function localIso(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, "0")}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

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
