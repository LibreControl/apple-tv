/** HomeKit TLV8. Repeated tags are fragments of one logical value. */
export function encodeTlv(values: Record<number, Uint8Array | number>): Buffer {
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(values)) {
    const tag = Number(key);
    if (!Number.isInteger(tag) || tag < 0 || tag > 255) throw new RangeError("Invalid TLV tag");
    if (typeof value === "number" && (!Number.isInteger(value) || value < 0 || value > 255)) {
      throw new RangeError("TLV numeric values must be bytes");
    }
    const bytes = typeof value === "number" ? Buffer.from([value]) : value;
    for (let offset = 0; ; offset += 255) {
      const length = Math.min(255, bytes.length - offset);
      parts.push(Buffer.from([tag, length]), Buffer.from(bytes.subarray(offset, offset + length)));
      if (offset + length === bytes.length) break;
    }
  }
  return Buffer.concat(parts);
}

export function decodeTlv(data: Uint8Array): Map<number, Buffer> {
  const fragments = new Map<number, Buffer[]>();
  for (let offset = 0; offset < data.length; ) {
    if (data.length - offset < 2) throw new Error("Truncated TLV header");
    const tag = data[offset++];
    const length = data[offset++];
    if (length > data.length - offset) throw new Error("Truncated TLV value");
    const values = fragments.get(tag) ?? [];
    values.push(Buffer.from(data.subarray(offset, offset + length)));
    fragments.set(tag, values);
    offset += length;
  }
  return new Map([...fragments].map(([tag, values]) => [tag, Buffer.concat(values)]));
}
