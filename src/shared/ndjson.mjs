export function createJsonLineReader(stream, onMessage) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      onMessage(JSON.parse(line));
    }
  });
}

export function writeJsonLine(stream, obj) {
  stream.write(`${JSON.stringify(obj)}\n`);
}
