async function* records(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const {done, value} = await reader.read();
      buffered += done ? decoder.decode() : decoder.decode(value, {stream: true});
      const lines = buffered.split("\n");
      buffered = lines.pop();
      for (const line of lines) if (line.trim()) yield JSON.parse(line);
      if (done) { if (buffered.trim()) yield JSON.parse(buffered); break; }
    }
  } finally { reader.releaseLock(); }
}
