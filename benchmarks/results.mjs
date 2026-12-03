const text = (value) => (typeof value === "string" ? value : JSON.stringify(value));

export function observed(value) {
  return value && typeof value === "object" && "benchmarkValue" in value
    ? value.benchmarkValue
    : value;
}

export function output(value, wire) {
  return { benchmarkValue: value, wireBytes: Buffer.byteLength(text(wire)) };
}

export function mcpValue(packet, isPW) {
  const source = packet.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  const json = isPW
    ? source.match(/### Result\n([\s\S]*?)(?:\n### |$)/u)?.[1]
    : source.match(/```json\n([\s\S]*?)\n```/u)?.[1];
  if (json === undefined) throw Error(`MCP returned no result section: ${source.slice(0, 500)}`);
  return output(JSON.parse(json), packet);
}

export function kimiValue(envelope, selector = (data) => data) {
  if (!envelope || typeof envelope !== "object" || typeof envelope.ok !== "boolean") {
    throw Error(`invalid Kimi daemon envelope: ${text(envelope).slice(0, 300)}`);
  }
  if (!envelope.ok) {
    const code = envelope.error?.code ?? "unknown_error";
    const message = envelope.error?.message ?? "Kimi daemon returned ok:false";
    throw Error(`kimi-webbridge ${code}: ${message}`);
  }
  return output(selector(envelope.data), envelope);
}

export function opencodeValue(packet) {
  if (!packet || typeof packet !== "object") {
    throw Error(`invalid OpenCode Browse MCP packet: ${text(packet).slice(0, 300)}`);
  }
  if (packet.isError) {
    throw Error(`opencode-browse MCP error: ${text(packet).slice(0, 500)}`);
  }
  if (packet.structuredContent !== undefined) {
    const structured = packet.structuredContent;
    const value =
      structured && typeof structured === "object" && "value" in structured
        ? structured.value
        : structured && typeof structured === "object" && "result" in structured
          ? structured.result
          : structured;
    return output(value, packet);
  }
  const combined = (packet.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  const fenced = combined.match(/```json\n([\s\S]*?)\n```/u)?.[1];
  if (fenced !== undefined) {
    return output(JSON.parse(fenced), packet);
  }
  try {
    return output(JSON.parse(combined), packet);
  } catch {
    return output(combined, packet);
  }
}
