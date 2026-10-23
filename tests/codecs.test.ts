import { describe, expect, it } from "vitest";
import { decodeOpack, encodeOpack, opackFloat } from "../src/codec/opack.js";
import { decodeTlv, encodeTlv } from "../src/codec/tlv.js";
import {
  createRtiClearTextPayload,
  createRtiInputTextPayload,
  decodePlist,
  encodePlist,
  PlistUid,
  readKeyboardSession,
} from "../src/codec/bplist.js";

// Independently generated with Python standard-library plistlib, not this encoder.
const keyboardArchive = Buffer.from(
  "62706c6973743030d4010203040506070c59246172636869766572582476657273696f6e5424746f7058246f626a656374735f100f4e534b65796564417263686976657212000186a0d208090a0b5b73657373696f6e555549445d646f63756d656e74537461746580018002a50d0e0f121555246e756c6c4f1010000102030405060708090a0b0c0d0e0fd1101155646f6353748003d113145f1012636f6e746578744265666f7265496e70757480046700430061006600e90020d83dde0008111b24293244494e5a686a6c72788b8e949699aeb000000000000001010000000000000016000000000000000000000000000000bf",
  "hex",
);

describe("Companion OPACK wire format", () => {
  it("decodes a manually specified command dictionary and scalar references", () => {
    // {_i:'_hidC', _t:2, _c:{_h:1,_s:1}}; compact integers have an offset of 8.
    const wire = Buffer.from("e3425f69455f68696443425f740a425f63e2425f6809425f7309", "hex");
    expect(decodeOpack(wire)).toEqual({ _i: "_hidC", _t: 2, _c: { _h: 1, _s: 1 } });
    expect(decodeOpack(Buffer.from("d343616263a043646566", "hex"))).toEqual(["abc", "abc", "def"]);
    expect(encodeOpack(["abc", "abc", "def"]).toString("hex")).toBe("d343616263a043646566");
  });
  it("uses little-endian integer widths and explicit float64 touch timestamps", () => {
    expect(encodeOpack(256).toString("hex")).toBe("310001");
    expect(encodeOpack(opackFloat(1000)).toString("hex")).toBe("360000000000408f40");
    expect(decodeOpack(Buffer.from("350000c03f", "hex"))).toBe(1.5);
    expect(decodeOpack(Buffer.from("d26121" + "61".repeat(33) + "a0", "hex"))).toEqual([
      "a".repeat(33),
      "a".repeat(33),
    ]);
  });
  it("handles terminated containers and rejects malformed boundaries", () => {
    expect(decodeOpack(Buffer.from("df0809010403", "hex"))).toEqual([0, 1, true, null]);
    expect(decodeOpack(Buffer.from("ef41610803", "hex"))).toEqual({ a: 0 });
    for (const hex of [
      "",
      "43",
      "430102",
      "31ff",
      "91ff",
      "a0",
      "c100",
      "df08",
      "ef416103",
      "0404",
      "ff",
      "330000000000002000",
    ]) {
      expect(() => decodeOpack(Buffer.from(hex, "hex")), hex).toThrow();
    }
    const cycle: unknown[] = [];
    cycle.push(cycle);
    expect(() => encodeOpack(cycle)).toThrow(/Cyclic/);
    expect(() => encodeOpack(-1)).toThrow();
  });
  it("does not mutate prototypes from untrusted dictionary keys", () => {
    const result = decodeOpack(Buffer.from("e1495f5f70726f746f5f5f01", "hex")) as object;
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
  });
});

describe("HomeKit TLV8 wire format", () => {
  it("encodes state bytes and retains empty values", () => {
    expect(
      encodeTlv({ 6: 1, 3: Buffer.from("abcd", "hex"), 255: Buffer.alloc(0) }).toString("hex"),
    ).toBe("0302abcd060101ff00");
    expect(decodeTlv(Buffer.from("0601020302abcd0301ef", "hex"))).toEqual(
      new Map([
        [6, Buffer.from([2])],
        [3, Buffer.from("abcdef", "hex")],
      ]),
    );
  });
  it("fragments exactly at 255 bytes without a spurious empty fragment", () => {
    const value = Buffer.alloc(510, 0x5a);
    const wire = encodeTlv({ 3: value });
    expect(wire.length).toBe(514);
    expect(wire.subarray(0, 2)).toEqual(Buffer.from([3, 255]));
    expect(wire.subarray(257, 259)).toEqual(Buffer.from([3, 255]));
    expect(decodeTlv(wire).get(3)).toEqual(value);
    expect(encodeTlv({ 3: Buffer.alloc(256) }).subarray(257, 259)).toEqual(Buffer.from([3, 1]));
  });
  it("rejects truncated headers, values, tags, and numeric bytes", () => {
    for (const hex of ["01", "0102ff", "0100ff"])
      expect(() => decodeTlv(Buffer.from(hex, "hex"))).toThrow();
    expect(() => encodeTlv({ 256: 0 })).toThrow();
    expect(() => encodeTlv({ 6: -1 })).toThrow();
    expect(() => encodeTlv({ 6: 256 })).toThrow();
  });
});

describe("binary plist and keyboard archives", () => {
  it("reads an independent keyed archive with Unicode, UID, and data objects", () => {
    const parsed = decodePlist(keyboardArchive) as Record<string, unknown>;
    expect(parsed.$archiver).toBe("NSKeyedArchiver");
    expect(parsed.$top).toEqual({ sessionUUID: new PlistUid(1), documentState: new PlistUid(2) });
    expect(readKeyboardSession(keyboardArchive)).toEqual({
      sessionUuid: Buffer.from(Array.from({ length: 16 }, (_, index) => index)),
      text: "Café 😀",
    });
    // A wholly specified minimal plist containing UID(2), with one offset-table entry.
    const uidWire = Buffer.from(
      "62706c6973743030800208000000000000010100000000000000010000000000000000000000000000000a",
      "hex",
    );
    expect(decodePlist(uidWire)).toEqual(new PlistUid(2));
    expect(encodePlist(new PlistUid(2))).toEqual(uidWire);
  });
  it("preserves RTI object graph classes and distinct clear/insert operations", () => {
    const uuid = Buffer.alloc(16, 0xab);
    const clear = decodePlist(createRtiClearTextPayload(uuid)) as {
      $objects: Record<string, unknown>[];
    };
    const insert = decodePlist(createRtiInputTextPayload(uuid, "日本語😀")) as {
      $objects: unknown[];
    };
    expect(clear.$objects[1]).toEqual({
      $class: new PlistUid(7),
      targetSessionUUID: new PlistUid(5),
      keyboardOutput: new PlistUid(2),
      textToAssert: new PlistUid(4),
    });
    expect(clear.$objects[4]).toBe("");
    expect(insert.$objects[2]).toEqual({ insertionText: new PlistUid(3), $class: new PlistUid(4) });
    expect(insert.$objects[3]).toBe("日本語😀");
    expect(insert.$objects[5]).toEqual({ "NS.uuidbytes": uuid, $class: new PlistUid(6) });
    expect(() => createRtiClearTextPayload(Buffer.alloc(15))).toThrow();
  });
  it("covers scalar widths, dates, extended lengths, and nested dictionaries", () => {
    const value = {
      empty: [],
      data: Buffer.alloc(300, 7),
      text: "é".repeat(20),
      values: [null, true, false, -42, 255, 65536, 1.25, new Date("2001-01-01T00:00:01Z")],
    };
    expect(decodePlist(encodePlist(value))).toEqual(value);
    expect(() => encodePlist(undefined)).toThrow();
    expect(() => encodePlist({ value: Number.NaN })).toThrow();
  });
  it("rejects aliased physical offsets before allocating duplicated data objects", () => {
    // Four object IDs: an array and three IDs sharing one data blob.
    // A repeated reference to ONE object ID is valid; distinct IDs at one offset are not.
    const trailer = Buffer.alloc(32);
    trailer[6] = 1;
    trailer[7] = 1;
    trailer.writeBigUInt64BE(4n, 8);
    trailer.writeBigUInt64BE(16n, 24);
    const malicious = Buffer.concat([
      Buffer.from("bplist00"),
      Buffer.from([0xa3, 1, 2, 3, 0x43, 0xaa, 0xbb, 0xcc]),
      Buffer.from([8, 12, 12, 12]),
      trailer,
    ]);
    expect(() => decodePlist(malicious)).toThrow(/Duplicate plist object offset/);
    // A legitimate shared object is referenced twice through the same ID.
    const sharedTrailer = Buffer.alloc(32);
    sharedTrailer[6] = 1;
    sharedTrailer[7] = 1;
    sharedTrailer.writeBigUInt64BE(2n, 8);
    sharedTrailer.writeBigUInt64BE(15n, 24);
    const shared = Buffer.concat([
      Buffer.from("bplist00"),
      Buffer.from([0xa2, 1, 1, 0x43, 0xaa, 0xbb, 0xcc]),
      Buffer.from([8, 11]),
      sharedTrailer,
    ]);
    const decoded = decodePlist(shared) as Buffer[];
    expect(decoded).toEqual([Buffer.from("aabbcc", "hex"), Buffer.from("aabbcc", "hex")]);
    expect(decoded[0]).toBe(decoded[1]);
  });
  it("rejects invalid object references, offsets, lengths, and cyclic graphs", () => {
    for (const length of [0, 7, 39, keyboardArchive.length - 1])
      expect(() => decodePlist(keyboardArchive.subarray(0, length))).toThrow();
    const badRoot = Buffer.from(keyboardArchive);
    badRoot.writeBigUInt64BE(999n, badRoot.length - 16);
    expect(() => decodePlist(badRoot)).toThrow();
    const badOffset = Buffer.from(keyboardArchive);
    badOffset[0xbf] = 0xff;
    expect(() => decodePlist(badOffset)).toThrow();
    const badLength = Buffer.from(keyboardArchive);
    badLength[8] = 0xdf;
    expect(() => decodePlist(badLength)).toThrow();
    const badReference = Buffer.from(keyboardArchive);
    badReference[9] = 0xff;
    expect(() => decodePlist(badReference)).toThrow(/reference/);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => encodePlist(cycle)).toThrow(/Cyclic/);
    // One array object pointing to itself, followed by its offset table and trailer.
    expect(() =>
      decodePlist(
        Buffer.from(
          "62706c6973743030a10008000000000000010100000000000000010000000000000000000000000000000a",
          "hex",
        ),
      ),
    ).toThrow(/Cyclic/);
  });
});
