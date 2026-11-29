import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const peer = vi.hoisted(() => ({
  sockets: [] as {
    emit(event: string, packet?: Buffer): boolean;
    close: Mock;
    setMulticastInterface: Mock;
    setMulticastTTL: Mock;
  }[],
  sent: [] as Buffer[],
  destinations: [] as { port: number; address: string }[],
  bindings: [] as { port: number; address?: string }[],
}));

vi.mock("node:os", () => ({
  networkInterfaces: () => ({ en0: [{ family: "IPv4", address: "192.0.2.10", internal: false }] }),
}));
vi.mock("node:dgram", async () => {
  // Vitest hoists this factory before static imports initialize; load its test-only emitter here.
  const { EventEmitter } = await import("node:events");
  class PeerSocket extends EventEmitter {
    close = vi.fn();
    setMulticastInterface = vi.fn();
    setMulticastTTL = vi.fn();
    bind(options: { port: number; address?: string }): void {
      peer.bindings.push(options);
      this.emit("listening");
    }
    send(packet: Buffer, port: number, address: string, callback: () => void): void {
      peer.sent.push(Buffer.from(packet));
      peer.destinations.push({ port, address });
      callback();
    }
  }
  return {
    default: {
      createSocket: () => {
        const socket = new PeerSocket();
        peer.sockets.push(socket);
        return socket;
      },
    },
  };
});

import { discoverDevices, resolveDevice } from "../src/discovery/native.js";

const service = ["_companion-link", "_tcp", "local"];
const host = ["living-room", "local"];

// Test-side DNS packet builder uses raw labels, never production name escaping.
function wireName(labels: string[]): Buffer {
  return Buffer.concat([
    ...labels.map((label) => {
      const bytes = Buffer.from(label, "utf8");
      return Buffer.concat([Buffer.from([bytes.length]), bytes]);
    }),
    Buffer.from([0]),
  ]);
}
function resource(owner: string[], type: number, value: Buffer, ttl: number): Buffer {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(0x8001, 2);
  header.writeUInt32BE(ttl, 4);
  header.writeUInt16BE(value.length, 8);
  return Buffer.concat([wireName(owner), header, value]);
}
function answer(records: Buffer[]): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(records.length, 6);
  return Buffer.concat([header, ...records]);
}
function deviceAnswer(name: string, ttl = 120, ipv6 = false): Buffer {
  const instance = [name, ...service];
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(49153, 4);
  const txt = Buffer.from("rpmd=J305AP");
  return answer([
    resource(service, 12, wireName(instance), ttl),
    resource(instance, 33, Buffer.concat([srv, wireName(host)]), ttl),
    resource(instance, 16, Buffer.concat([Buffer.from([txt.length]), txt]), ttl),
    resource(
      host,
      ipv6 ? 28 : 1,
      Buffer.from(ipv6 ? "20010db8000000000000000000000001" : "c0000214", "hex"),
      ttl,
    ),
  ]);
}
function query(packet: Buffer): { labels: string[]; type: number } {
  const labels: string[] = [];
  let position = 12;
  while (packet[position]) {
    const length = packet[position++];
    labels.push(packet.toString("utf8", position, position + length));
    position += length;
  }
  return { labels, type: packet.readUInt16BE(position + 1) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  peer.sockets.length = 0;
  peer.sent.length = 0;
  peer.destinations.length = 0;
  peer.bindings.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("native discovery simulated DNS peer", () => {
  it("preserves multicast defaults and permits explicit loopback discovery transport", async () => {
    const defaults = discoverDevices(100);
    expect(peer.bindings).toEqual([{ port: 0, address: "192.0.2.10" }]);
    expect(peer.destinations).toEqual([
      { port: 5353, address: "224.0.0.251" },
      { port: 5353, address: "224.0.0.251" },
    ]);
    expect(peer.sockets[0].setMulticastInterface).toHaveBeenCalledWith("192.0.2.10");
    expect(peer.sockets[0].setMulticastTTL).toHaveBeenCalledWith(255);
    await vi.advanceTimersByTimeAsync(100);
    await defaults;

    peer.destinations.length = 0;
    const resolution = resolveDevice(
      { host: "192.0.2.20" },
      { mdnsAddress: "127.0.0.1", mdnsPort: 15353, networkInterfaces: ["127.0.0.1"] },
    );
    expect(peer.bindings.at(-1)).toEqual({ port: 0, address: "127.0.0.1" });
    expect(peer.sockets[1].setMulticastInterface).not.toHaveBeenCalled();
    expect(peer.sockets[1].setMulticastTTL).not.toHaveBeenCalled();
    peer.sockets[1].emit("message", deviceAnswer("Loopback peer"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await resolution).toMatchObject({ name: "Loopback peer", port: 49153 });
    expect(peer.destinations.length).toBeGreaterThan(2);
    expect(
      peer.destinations.every(({ port, address }) => port === 15353 && address === "127.0.0.1"),
    ).toBe(true);
    expect(peer.sockets[1].close).toHaveBeenCalledOnce();
  });

  it.each(["Living.Room", "Living\\Room", "Living.\\Room"])(
    "preserves literal instance-label punctuation in follow-up questions: %s",
    async (name) => {
      const discovery = discoverDevices(100);
      expect(peer.sockets).toHaveLength(1);
      // PTR alone forces production code to reconstruct the follow-up wire name.
      peer.sockets[0].emit(
        "message",
        answer([resource(service, 12, wireName([name, ...service]), 120)]),
      );
      const followups = peer.sent.map(query);
      expect(followups).toContainEqual({ labels: [name, ...service], type: 33 });
      expect(followups).toContainEqual({ labels: [name, ...service], type: 16 });
      // Splitting the dot into separate DNS labels or dropping a backslash would fail above.
      peer.sockets[0].emit("message", deviceAnswer(name));
      await vi.advanceTimersByTimeAsync(100);
      expect(await discovery).toEqual([
        expect.objectContaining({ name, address: "192.0.2.20", port: 49153, model: "J305AP" }),
      ]);
      expect(peer.sockets[0].close).toHaveBeenCalledOnce();
    },
  );

  it("expires TTL-one records before a three-second discovery completes", async () => {
    const discovery = discoverDevices(3000);
    peer.sockets[0].emit("message", deviceAnswer("Short lived", 1));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await discovery).toEqual([]);
    expect(peer.sockets[0].close).toHaveBeenCalledOnce();
  });

  it("renews expiration when the peer refreshes the same records", async () => {
    const discovery = discoverDevices(3000);
    peer.sockets[0].emit("message", deviceAnswer("Refreshed", 1));
    await vi.advanceTimersByTimeAsync(2500);
    peer.sockets[0].emit("message", deviceAnswer("Refreshed", 1));
    await vi.advanceTimersByTimeAsync(500);
    expect(await discovery).toEqual([expect.objectContaining({ name: "Refreshed", port: 49153 })]);
  });

  it("matches a compressed requested IPv6 address against uncompressed AAAA data", async () => {
    const resolution = resolveDevice({ host: "2001:db8::1" });
    peer.sockets[0].emit("message", deviceAnswer("IPv6 Apple TV", 120, true));
    await vi.advanceTimersByTimeAsync(3000);
    const device = await resolution;
    expect(device).toMatchObject({
      name: "IPv6 Apple TV",
      port: 49153,
      model: "J305AP",
      address: "2001:db8:0:0:0:0:0:1",
    });
    expect(device.addresses).toContain("2001:db8:0:0:0:0:0:1");
  });
});
