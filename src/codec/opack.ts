class FloatValue {
  constructor(readonly value: number) {}
}

export function opackFloat(value: number): unknown {
  return new FloatValue(value);
}

/** Companion OPACK, with little-endian scalar lengths and postorder scalar references. */
export function encodeOpack(value: unknown): Buffer {
  const parts: Buffer[] = [];
  const references = new Map<string, number>();
  const active = new Set<object>();
  function scalar(bytes: Buffer): void {
    if (bytes.length === 1) {
      parts.push(bytes);
      return;
    }
    const key = bytes.toString("hex");
    const reference = references.get(key);
    if (reference === undefined) {
      references.set(key, references.size);
      parts.push(bytes);
    } else if (reference <= 32) {
      parts.push(Buffer.from([0xa0 + reference]));
    } else {
      const size = reference <= 255 ? 1 : reference <= 65535 ? 2 : 4;
      const result = Buffer.alloc(1 + size);
      result[0] = 0xc0 + size;
      result.writeUIntLE(reference, 1, size);
      parts.push(result);
    }
  }
  function sized(bytes: Buffer, base: number, extended: number, widths: number[]): void {
    if (bytes.length <= 32) {
      scalar(Buffer.concat([Buffer.from([base + bytes.length]), bytes]));
      return;
    }
    const index = widths.findIndex((size) => bytes.length < 2 ** (size * 8));
    if (index < 0) throw new RangeError("OPACK value too large");
    const header = Buffer.alloc(1 + widths[index]);
    header[0] = extended + index;
    if (widths[index] === 8) header.writeBigUInt64LE(BigInt(bytes.length), 1);
    else header.writeUIntLE(bytes.length, 1, widths[index]);
    scalar(Buffer.concat([header, bytes]));
  }
  function visit(item: unknown, depth: number): void {
    if (depth > 128) throw new RangeError("OPACK nesting too deep");
    if (item === null || item === undefined) {
      scalar(Buffer.from([4]));
      return;
    }
    if (typeof item === "boolean") {
      scalar(Buffer.from([item ? 1 : 2]));
      return;
    }
    if (item instanceof FloatValue || typeof item === "number") {
      const number = item instanceof FloatValue ? item.value : item;
      if (!Number.isFinite(number)) throw new RangeError("Invalid OPACK number");
      if (!(item instanceof FloatValue) && Number.isInteger(number)) {
        if (!Number.isSafeInteger(number) || number < 0)
          throw new RangeError("OPACK integers must be unsigned safe integers");
        if (number < 40) {
          scalar(Buffer.from([number + 8]));
          return;
        }
        const size = number <= 255 ? 1 : number <= 65535 ? 2 : number <= 0xffffffff ? 4 : 8;
        const bytes = Buffer.alloc(size + 1);
        bytes[0] = 0x30 + Math.log2(size);
        if (size === 8) bytes.writeBigUInt64LE(BigInt(number), 1);
        else bytes.writeUIntLE(number, 1, size);
        scalar(bytes);
      } else {
        const bytes = Buffer.alloc(9);
        bytes[0] = 0x36;
        bytes.writeDoubleLE(number, 1);
        scalar(bytes);
      }
      return;
    }
    if (typeof item === "string") {
      sized(Buffer.from(item, "utf8"), 0x40, 0x61, [1, 2, 3, 4]);
      return;
    }
    if (item instanceof Uint8Array) {
      sized(Buffer.from(item), 0x70, 0x91, [1, 2, 4, 8]);
      return;
    }
    if (
      typeof item !== "object" ||
      (Object.getPrototypeOf(item) !== Object.prototype &&
        Object.getPrototypeOf(item) !== null &&
        !Array.isArray(item))
    ) {
      throw new TypeError("Unsupported OPACK value");
    }
    if (active.has(item)) throw new TypeError("Cyclic OPACK value");
    active.add(item);
    const array = Array.isArray(item);
    const entries = array ? item : Object.entries(item);
    parts.push(Buffer.from([(array ? 0xd0 : 0xe0) + Math.min(entries.length, 15)]));
    for (const entry of entries) {
      if (array) visit(entry, depth + 1);
      else {
        const [key, value] = entry as [string, unknown];
        visit(key, depth + 1);
        visit(value, depth + 1);
      }
    }
    if (entries.length >= 15) parts.push(Buffer.from([3]));
    active.delete(item);
  }
  visit(value, 0);
  return Buffer.concat(parts);
}

export function decodeOpack(data: Uint8Array): unknown {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const references: unknown[] = [];
  let offset = 0;
  function take(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0 || length > bytes.length - offset)
      throw new Error("Truncated OPACK value");
    const result = bytes.subarray(offset, offset + length);
    offset += length;
    return result;
  }
  function uint(size: number): number {
    const value = take(size);
    const result = size === 8 ? Number(value.readBigUInt64LE()) : value.readUIntLE(0, size);
    if (!Number.isSafeInteger(result)) throw new RangeError("OPACK integer exceeds safe range");
    return result;
  }
  function visit(depth: number): unknown {
    if (depth > 128) throw new RangeError("OPACK nesting too deep");
    const tag = take(1)[0];
    if (tag === 1 || tag === 2) return tag === 1;
    if (tag === 4) return null;
    if (tag >= 8 && tag <= 0x2f) return tag - 8;
    if (tag >= 0xa0 && tag <= 0xc4) {
      const index = tag <= 0xc0 ? tag - 0xa0 : uint(tag - 0xc0);
      if (index >= references.length) throw new Error("Invalid OPACK reference");
      return references[index];
    }
    if ((tag >= 0xd0 && tag <= 0xdf) || (tag >= 0xe0 && tag <= 0xef)) {
      const array = tag < 0xe0;
      const count = tag & 15;
      const result: unknown[] | Record<string, unknown> = array ? [] : {};
      for (let index = 0; count === 15 || index < count; index++) {
        if (count === 15 && bytes[offset] === 3) {
          offset++;
          break;
        }
        const key = visit(depth + 1);
        if (array) (result as unknown[]).push(key);
        else {
          if (typeof key !== "string") throw new Error("OPACK dictionary key is not a string");
          Object.defineProperty(result, key, {
            value: visit(depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      return result;
    }
    let value: unknown;
    if (tag === 5) value = Buffer.from(take(16));
    else if (tag === 6) value = uint(8);
    else if (tag >= 0x30 && tag <= 0x33) value = uint(2 ** (tag - 0x30));
    else if (tag === 0x35) value = take(4).readFloatLE();
    else if (tag === 0x36) value = take(8).readDoubleLE();
    else if (tag >= 0x40 && tag <= 0x64) {
      const length = tag <= 0x60 ? tag - 0x40 : uint(tag - 0x60);
      value = take(length).toString("utf8");
    } else if (tag >= 0x70 && tag <= 0x94) {
      const length = tag <= 0x90 ? tag - 0x70 : uint(2 ** (tag - 0x91));
      value = Buffer.from(take(length));
    } else throw new Error(`Unsupported OPACK tag: ${tag}`);
    // Empty strings/data use a single-byte tag and do not occupy reference slots.
    if (!(tag === 0x40 || tag === 0x70)) references.push(value);
    return value;
  }
  const result = visit(0);
  if (offset !== bytes.length) throw new Error("Trailing OPACK bytes");
  return result;
}
