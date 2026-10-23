/** An NSKeyedArchiver object-table reference, distinct from a plist integer. */
export class PlistUid {
  constructor(readonly value: number) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid plist UID");
  }
}

const APPLE_EPOCH = Date.UTC(2001, 0, 1);
function width(value: number): number {
  return value <= 255 ? 1 : value <= 65535 ? 2 : value <= 0xffffffff ? 4 : 8;
}
function unsigned(value: number | bigint, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  if (size === 8) bytes.writeBigUInt64BE(BigInt(value));
  else bytes.writeUIntBE(Number(value), 0, size);
  return bytes;
}
function lengthHeader(kind: number, length: number): Buffer {
  if (length < 15) return Buffer.from([kind | length]);
  const size = width(length);
  return Buffer.concat([Buffer.from([kind | 15, 0x10 | Math.log2(size)]), unsigned(length, size)]);
}

type Entry = { value: unknown; children?: number[]; keys?: number[] };

export function encodePlist(value: unknown): Buffer {
  const entries: Entry[] = [];
  const active = new Set<object>();
  function collect(item: unknown, depth: number): number {
    if (depth > 128) throw new RangeError("Plist nesting too deep");
    const index = entries.length;
    const entry: Entry = { value: item };
    entries.push(entry);
    if (
      item !== null &&
      typeof item === "object" &&
      !(item instanceof Uint8Array) &&
      !(item instanceof Date) &&
      !(item instanceof PlistUid)
    ) {
      if (active.has(item)) throw new TypeError("Cyclic plist value");
      if (
        !Array.isArray(item) &&
        Object.getPrototypeOf(item) !== Object.prototype &&
        Object.getPrototypeOf(item) !== null
      )
        throw new TypeError("Unsupported plist object");
      active.add(item);
      if (Array.isArray(item)) entry.children = item.map((child) => collect(child, depth + 1));
      else {
        const pairs = Object.entries(item);
        entry.keys = pairs.map(([key]) => collect(key, depth + 1));
        entry.children = pairs.map(([, child]) => collect(child, depth + 1));
      }
      active.delete(item);
    }
    return index;
  }
  collect(value, 0);
  const referenceSize = width(entries.length - 1);
  const objects = entries.map((entry) => {
    const item = entry.value;
    if (item === null) return Buffer.from([0]);
    if (typeof item === "boolean") return Buffer.from([item ? 9 : 8]);
    if (item instanceof PlistUid) {
      const size = width(item.value);
      return Buffer.concat([Buffer.from([0x80 | (size - 1)]), unsigned(item.value, size)]);
    }
    if (typeof item === "number" || typeof item === "bigint") {
      if (typeof item === "number" && !Number.isFinite(item))
        throw new RangeError("Invalid plist number");
      if (typeof item === "bigint" || Number.isInteger(item)) {
        if (typeof item === "number" && !Number.isSafeInteger(item))
          throw new RangeError("Unsafe plist integer");
        const integer = BigInt(item);
        if (integer < -(1n << 63n) || integer >= 1n << 63n)
          throw new RangeError("Plist integer out of range");
        const size = integer < 0n || integer > 0xffffffffn ? 8 : width(Number(integer));
        return Buffer.concat([
          Buffer.from([0x10 | Math.log2(size)]),
          unsigned(BigInt.asUintN(size * 8, integer), size),
        ]);
      }
      const bytes = Buffer.alloc(9);
      bytes[0] = 0x23;
      bytes.writeDoubleBE(item, 1);
      return bytes;
    }
    if (item instanceof Date) {
      if (!Number.isFinite(item.getTime())) throw new RangeError("Invalid plist date");
      const bytes = Buffer.alloc(9);
      bytes[0] = 0x33;
      bytes.writeDoubleBE((item.getTime() - APPLE_EPOCH) / 1000, 1);
      return bytes;
    }
    if (typeof item === "string") {
      const ascii = Buffer.byteLength(item, "utf8") === item.length;
      const bytes = Buffer.from(item, ascii ? "ascii" : "utf16le");
      if (!ascii) bytes.swap16();
      return Buffer.concat([lengthHeader(ascii ? 0x50 : 0x60, item.length), bytes]);
    }
    if (item instanceof Uint8Array) return Buffer.concat([lengthHeader(0x40, item.length), item]);
    if (entry.children) {
      const refs = [...(entry.keys ?? []), ...entry.children].map((index) =>
        unsigned(index, referenceSize),
      );
      return Buffer.concat([
        lengthHeader(entry.keys ? 0xd0 : 0xa0, entry.children.length),
        ...refs,
      ]);
    }
    throw new TypeError("Unsupported plist value");
  });
  let offset = 8;
  const offsets = objects.map((object) => {
    const current = offset;
    offset += object.length;
    return current;
  });
  const offsetSize = width(offset);
  const trailer = Buffer.alloc(32);
  trailer[6] = offsetSize;
  trailer[7] = referenceSize;
  trailer.writeBigUInt64BE(BigInt(entries.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(offset), 24);
  return Buffer.concat([
    Buffer.from("bplist00"),
    ...objects,
    ...offsets.map((position) => unsigned(position, offsetSize)),
    trailer,
  ]);
}

export function decodePlist(data: Uint8Array): unknown {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 40 || bytes.subarray(0, 8).toString("ascii") !== "bplist00")
    throw new Error("Invalid binary plist header");
  const trailerOffset = bytes.length - 32;
  function integer(offset: number, size: number, end: number): bigint {
    if (size < 1 || size > 16 || offset < 0 || offset + size > end)
      throw new Error("Truncated plist integer");
    let value = 0n;
    for (let index = 0; index < size; index++)
      value = (value << 8n) | BigInt(bytes[offset + index]);
    return value;
  }
  function safe(value: bigint): number {
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new RangeError("Plist index exceeds safe range");
    return Number(value);
  }
  const offsetSize = bytes[trailerOffset + 6];
  const referenceSize = bytes[trailerOffset + 7];
  if (![1, 2, 4, 8].includes(offsetSize) || ![1, 2, 4, 8].includes(referenceSize))
    throw new Error("Invalid plist table widths");
  const count = safe(integer(trailerOffset + 8, 8, bytes.length));
  const root = safe(integer(trailerOffset + 16, 8, bytes.length));
  const table = safe(integer(trailerOffset + 24, 8, bytes.length));
  if (
    count === 0 ||
    root >= count ||
    table < 8 ||
    table > trailerOffset ||
    count > (trailerOffset - table) / offsetSize
  )
    throw new Error("Invalid plist offset table");
  const offsets: number[] = [];
  for (let index = 0; index < count; index++) {
    const offset = safe(integer(table + index * offsetSize, offsetSize, trailerOffset));
    if (offset < 8 || offset >= table) throw new Error("Invalid plist object offset");
    offsets.push(offset);
  }
  const uniqueOffsets = new Set(offsets);
  // Aliased IDs could repeatedly allocate one large data object from a tiny table.
  if (uniqueOffsets.size !== offsets.length) throw new Error("Duplicate plist object offset");
  const sorted = [...uniqueOffsets].sort((a, b) => a - b);
  const ends = new Map(sorted.map((offset, index) => [offset, sorted[index + 1] ?? table]));
  const cached = new Map<number, unknown>();
  const active = new Set<number>();
  function parse(index: number, depth: number): unknown {
    if (depth > 128) throw new RangeError("Plist nesting too deep");
    if (index >= count) throw new Error("Invalid plist object reference");
    if (active.has(index)) throw new Error("Cyclic plist object reference");
    if (cached.has(index)) return cached.get(index);
    active.add(index);
    let position = offsets[index];
    const end = ends.get(position)!;
    const marker = bytes[position++];
    const kind = marker >> 4;
    const info = marker & 15;
    function take(length: number): Buffer {
      if (!Number.isSafeInteger(length) || length < 0 || length > end - position)
        throw new Error("Truncated plist object");
      const result = bytes.subarray(position, position + length);
      position += length;
      return result;
    }
    function length(): number {
      if (info !== 15) return info;
      const tag = take(1)[0];
      if (tag >> 4 !== 1 || (tag & 15) > 3) throw new Error("Invalid plist object length");
      const size = 2 ** (tag & 15);
      const result = safe(integer(position, size, end));
      position += size;
      return result;
    }
    let value: unknown;
    if (kind === 0) {
      if (info === 0) value = null;
      else if (info === 8 || info === 9) value = info === 9;
      else throw new Error("Unsupported plist simple value");
    } else if (kind === 1) {
      const size = 2 ** info;
      let number = integer(position, size, end);
      if (size === 8 && number >= 1n << 63n) number -= 1n << 64n;
      value =
        number >= BigInt(Number.MIN_SAFE_INTEGER) && number <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(number)
          : number;
    } else if (kind === 2) {
      if (info !== 2 && info !== 3) throw new Error("Invalid plist real width");
      const raw = take(2 ** info);
      value = info === 2 ? raw.readFloatBE() : raw.readDoubleBE();
    } else if (marker === 0x33) value = new Date(APPLE_EPOCH + take(8).readDoubleBE() * 1000);
    else if (kind === 4) value = Buffer.from(take(length()));
    else if (kind === 5 || kind === 6) {
      const raw = take(length() * (kind === 6 ? 2 : 1));
      value = kind === 5 ? raw.toString("ascii") : Buffer.from(raw).swap16().toString("utf16le");
    } else if (kind === 8) value = new PlistUid(safe(integer(position, info + 1, end)));
    else if (kind === 0xa || kind === 0xc || kind === 0xd) {
      const size = length();
      const groups = kind === 0xd ? 2 : 1;
      if (size > (end - position) / referenceSize / groups)
        throw new Error("Truncated plist references");
      const refs: number[] = [];
      for (let item = 0; item < size * groups; item++) {
        refs.push(safe(integer(position, referenceSize, end)));
        position += referenceSize;
      }
      if (kind === 0xd) {
        const object: Record<string, unknown> = {};
        for (let item = 0; item < size; item++) {
          const key = parse(refs[item], depth + 1);
          if (typeof key !== "string") throw new Error("Plist dictionary key is not a string");
          Object.defineProperty(object, key, {
            value: parse(refs[size + item], depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        value = object;
      } else value = refs.map((ref) => parse(ref, depth + 1));
    } else throw new Error(`Unsupported plist marker: ${marker}`);
    active.delete(index);
    cached.set(index, value);
    return value;
  }
  return parse(root, 0);
}

function rtiPayload(sessionUuid: Buffer, text: string | undefined): Buffer {
  if (sessionUuid.length !== 16) throw new RangeError("RTI session UUID must contain 16 bytes");
  const clear = text === undefined;
  return encodePlist({
    $version: 100000,
    $archiver: "RTIKeyedArchiver",
    $top: { textOperations: new PlistUid(1) },
    $objects: [
      "$null",
      {
        $class: new PlistUid(7),
        targetSessionUUID: new PlistUid(5),
        keyboardOutput: new PlistUid(2),
        ...(clear ? { textToAssert: new PlistUid(4) } : {}),
      },
      clear
        ? { $class: new PlistUid(3) }
        : { insertionText: new PlistUid(3), $class: new PlistUid(4) },
      clear ? { $classname: "TIKeyboardOutput", $classes: ["TIKeyboardOutput", "NSObject"] } : text,
      clear ? "" : { $classname: "TIKeyboardOutput", $classes: ["TIKeyboardOutput", "NSObject"] },
      { "NS.uuidbytes": sessionUuid, $class: new PlistUid(6) },
      { $classname: "NSUUID", $classes: ["NSUUID", "NSObject"] },
      { $classname: "RTITextOperations", $classes: ["RTITextOperations", "NSObject"] },
    ],
  });
}

export function createRtiClearTextPayload(sessionUuid: Buffer): Buffer {
  return rtiPayload(sessionUuid, undefined);
}
export function createRtiInputTextPayload(sessionUuid: Buffer, text: string): Buffer {
  return rtiPayload(sessionUuid, text);
}
export function readKeyboardSession(
  data: Uint8Array,
): { sessionUuid: Buffer; text: string } | undefined {
  const decoded = decodePlist(data);
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
  const archive = decoded as Record<string, unknown>;
  const objects = archive.$objects;
  if (!Array.isArray(objects)) return undefined;
  const archiveObjects: unknown[] = objects;
  function resolve(value: unknown): unknown {
    if (!(value instanceof PlistUid)) return value;
    if (value.value >= archiveObjects.length) throw new Error("Invalid keyed archive UID");
    return archiveObjects[value.value];
  }
  function path(...keys: string[]): unknown {
    let current: unknown = archive.$top;
    for (const key of keys) {
      current = resolve(current);
      if (!current || typeof current !== "object") return undefined;
      current = (current as Record<string, unknown>)[key];
    }
    return resolve(current);
  }
  const session = path("sessionUUID");
  const sessionUuid = Buffer.isBuffer(session) ? session : path("sessionUUID", "NS.uuidbytes");
  const text = path("documentState", "docSt", "contextBeforeInput");
  if (!Buffer.isBuffer(sessionUuid) || sessionUuid.length !== 16) return undefined;
  return { sessionUuid, text: typeof text === "string" ? text : "" };
}
