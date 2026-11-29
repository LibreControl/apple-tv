import { describe, expect, it } from "vitest";
import {
  discoverDevices,
  parseDnsRecords,
  resolveDiscoveredDevice,
  type NativeDevice,
} from "../src/discovery/native.js";

// Fixed DNS response bytes, independent of the implementation's query encoder.
const AddressResponse = Buffer.from(
  "000084000000000100000000" + "056170706c65056c6f63616c00" + "00010001000000780004c000020a",
  "hex",
);

describe("native mDNS records", () => {
  it("reads IPv4 and cache-flush class from a response", () => {
    const packet = Buffer.from(AddressResponse);
    packet.writeUInt16BE(0x8001, 27);
    expect(parseDnsRecords(packet)).toEqual([
      { name: "apple.local", type: 1, ttl: 120, value: "192.0.2.10" },
    ]);
  });

  it("resolves compressed names across additional records", () => {
    const packet = Buffer.concat([
      AddressResponse,
      Buffer.from("c00c0010000100000078000a096d6f64656c3d4a3432", "hex"),
    ]);
    packet.writeUInt16BE(1, 10);
    expect(parseDnsRecords(packet)[1]).toEqual({
      name: "apple.local",
      type: 16,
      ttl: 120,
      value: { model: "J42" },
    });
  });

  it("rejects compression cycles without hanging", () => {
    const packet = Buffer.from("000084000000000100000000c00c0001000100000001000401020304", "hex");
    expect(() => parseDnsRecords(packet)).toThrow("invalid DNS name");
  });

  it("rejects truncated data and malformed TXT entries", () => {
    expect(() => parseDnsRecords(AddressResponse.subarray(0, -1))).toThrow("truncated DNS data");
    const packet = Buffer.from(AddressResponse);
    packet.writeUInt16BE(16, 25);
    packet[35] = 255;
    expect(() => parseDnsRecords(packet)).toThrow("truncated DNS TXT entry");
  });

  it("does not accept queries as responses", () => {
    const packet = Buffer.from(AddressResponse);
    packet.writeUInt16BE(0, 2);
    expect(parseDnsRecords(packet)).toEqual([]);
  });

  it("bounds discovery deadlines before opening sockets", async () => {
    await expect(discoverDevices(-1)).rejects.toThrow("invalid discovery timeout");
    await expect(discoverDevices(0)).resolves.toEqual([]);
  });
});

describe("native discovery target resolution", () => {
  const first: NativeDevice = {
    name: "Apple TV",
    identifier: "first-id",
    address: "192.0.2.10",
    addresses: ["192.0.2.10", "2001:db8:0:0:0:0:0:1"],
    port: 49153,
    airplayPort: 7001,
    model: "J305AP",
    properties: {},
  };
  const second: NativeDevice = {
    ...first,
    identifier: "second-id",
    address: "192.0.2.20",
    addresses: ["192.0.2.20"],
    port: 49154,
  };
  const devices = [first, second];

  it("prefers an exact saved identifier over a stale IP owned by a same-name receiver", () => {
    expect(
      resolveDiscoveredDevice(devices, {
        host: first.address,
        identifier: second.identifier,
        name: first.name,
      }),
    ).toBe(second);
    expect(
      resolveDiscoveredDevice(devices, { host: "192.0.2.99", identifier: first.identifier }),
    ).toBe(first);
  });

  it("requires a unique address when no saved identifier is supplied", () => {
    expect(resolveDiscoveredDevice(devices, { host: second.address, name: first.name })).toBe(
      second,
    );
    expect(resolveDiscoveredDevice(devices, { host: "2001:db8::1" })).toBe(first);
    expect(() =>
      resolveDiscoveredDevice([first, { ...second, addresses: [first.address] }], {
        host: first.address,
      }),
    ).toThrow("ambiguous");
  });

  it("rejects absent IDs or addresses rather than selecting names or inventing ports", () => {
    for (const target of [
      { host: first.address, identifier: "missing-id" },
      { host: "192.0.2.99", name: first.name },
    ]) {
      expect(() => resolveDiscoveredDevice(devices, target)).toThrow("not discovered");
    }
    expect(() => resolveDiscoveredDevice([], { host: first.address })).toThrow("not discovered");
  });

  it("rejects duplicate exact identifiers even if one address matches", () => {
    expect(() =>
      resolveDiscoveredDevice([first, { ...second, identifier: first.identifier }], {
        host: first.address,
        identifier: first.identifier,
      }),
    ).toThrow("ambiguous");
  });
});
