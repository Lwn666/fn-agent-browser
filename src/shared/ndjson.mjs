const MAX_LINE = 64 * 1024 * 1024;

export function createJsonLineReader(stream, onMessage, onInvalid) {
  let buffer = "";
  let overflowed = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    if (overflowed) return;
    buffer += chunk;
    if (buffer.length > MAX_LINE && buffer.indexOf("\n") < 0) {
      overflowed = true;
      buffer = "";
      if (onInvalid) onInvalid({ overflow: true, message: `message exceeded ${MAX_LINE} bytes` });
      return;
    }
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        // A stray HTTP request or garbage on the socket must not take the bridge down.
        if (onInvalid) onInvalid({ overflow: false, line });
        continue;
      }
      onMessage(msg);
    }
    if (buffer.length > MAX_LINE) {
      overflowed = true;
      buffer = "";
      if (onInvalid) onInvalid({ overflow: true, message: `message exceeded ${MAX_LINE} bytes` });
    }
  });
}

export function writeJsonLine(stream, obj) {
  return stream.write(`${JSON.stringify(obj)}\n`);
}
