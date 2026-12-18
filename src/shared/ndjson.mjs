export function createJsonLineReader(stream, onMessage, onInvalid) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 16 * 1024 * 1024) buffer = "";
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
        if (onInvalid) onInvalid(line);
        continue;
      }
      onMessage(msg);
    }
  });
}

export function writeJsonLine(stream, obj) {
  stream.write(`${JSON.stringify(obj)}\n`);
}
