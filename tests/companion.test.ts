import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { decodeOpack, encodeOpack } from "../src/codec/opack.js";
import { CompanionConnection } from "../src/protocol/companion.js";
import { decrypt, encrypted, frame } from "./helpers/companion-wire.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function peer(timeoutMs = 500) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const accepted = once(server, "connection");
  const connection = new CompanionConnection("127.0.0.1", address.port, timeoutMs);
  cleanup.push(() => connection.close());
  await connection.connect();
  const [socket] = (await accepted) as [Socket];
  let buffered = Buffer.alloc(0);
  const frames: Buffer[] = [];
  let notify: (() => void) | undefined;
  socket.on("data", (data: Buffer) => {
    buffered = Buffer.concat([buffered, data]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUIntBE(1, 3)) {
      const size = 4 + buffered.readUIntBE(1, 3);
      frames.push(buffered.subarray(0, size));
      buffered = buffered.subarray(size);
    }
    notify?.();
  });
  const next = async () => {
    while (!frames.length)
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    notify = undefined;
    return frames.shift()!;
  };
  return { connection, socket, next };
}

describe("Companion socket transport", () => {
  it("reassembles auth headers and payloads, matching start responses to next frames", async () => {
    const { connection, socket, next } = await peer();
    const result = connection.exchange(3, Buffer.from("010203", "hex"));
    expect((await next()).toString("hex")).toBe("03000003010203");
    // Literal peer frame rather than our production frame encoder.
    socket.write(Buffer.from("0400", "hex"));
    await delay(5);
    socket.write(Buffer.from("0002aa", "hex"));
    await delay(5);
    socket.write(Buffer.from("bb", "hex"));
    expect(await result).toEqual(Buffer.from("aabb", "hex"));
  });

  it("encrypts authenticated headers and directional counters; dispatches reordered replies and events", async () => {
    const { connection, socket, next } = await peer();
    const output = Buffer.alloc(32, 0x31),
      input = Buffer.alloc(32, 0x72);
    connection.enableEncryption(output, input);
    const events: unknown[] = [];
    const unsubscribe = connection.onEvent((id, content) => events.push([id, content]));
    const first = connection.sendCommand("first", { button: 6 });
    const second = connection.sendCommand("second");
    const request1 = decrypt(await next(), output, Buffer.from("000000000000000000000000", "hex"));
    // Companion places its counter at the start of the 12-byte nonce, unlike HAP.
    // A literal nonzero nonce prevents the simulated peer from mirroring a bad offset.
    const request2 = decrypt(await next(), output, Buffer.from("010000000000000000000000", "hex"));
    expect(request1).toMatchObject({ _i: "first", _t: 2, _c: { button: 6 } });
    expect(request2._x).not.toBe(request1._x);
    const packets = Buffer.concat([
      encrypted(encodeOpack({ _t: 3, _x: request2._x, _c: { result: 2 } }), input, 0n),
      encrypted(encodeOpack({ _t: 1, _i: "_iMC", _c: { state: 1 } }), input, 1n),
      encrypted(encodeOpack({ _t: 3, _x: request1._x, _c: { result: 1 } }), input, 2n),
    ]);
    socket.write(packets.subarray(0, 7));
    await delay(5);
    socket.write(packets.subarray(7));
    expect(await first).toMatchObject({ _c: { result: 1 } });
    expect(await second).toMatchObject({ _c: { result: 2 } });
    expect(events).toEqual([["_iMC", { state: 1 }]]);
    unsubscribe();
    await connection.sendEvent("_interest", { _regEvents: ["_iMC"] });
    expect(
      decrypt(await next(), output, Buffer.from("020000000000000000000000", "hex")),
    ).toMatchObject({ _t: 1, _i: "_interest" });
  });

  it("rejects all pending calls on invalid authentication tags", async () => {
    const { connection, socket, next } = await peer();
    const key = Buffer.alloc(32, 9);
    connection.enableEncryption(key, key);
    const pending = expect(connection.sendCommand("tamper")).rejects.toThrow();
    await next();
    const packet = encrypted(encodeOpack({ _t: 1, _i: "event", _c: {} }), key, 0n);
    packet[packet.length - 1] ^= 1;
    socket.write(packet);
    await pending;
    expect(connection.isConnected).toBe(false);
  });

  it("authenticates the Companion header as additional data", async () => {
    const { connection, socket, next } = await peer();
    const key = Buffer.alloc(32, 7);
    connection.enableEncryption(key, key);
    const pending = expect(connection.sendCommand("header-tamper")).rejects.toThrow();
    await next();
    const packet = encrypted(encodeOpack({ _t: 1, _i: "event", _c: {} }), key, 0n);
    packet[0] = 9;
    socket.write(packet);
    await pending;
    expect(connection.isConnected).toBe(false);
  });

  it("bounds requests, rejects command errors and remains usable after a command timeout", async () => {
    const { connection, socket, next } = await peer(50);
    const timedOut = expect(connection.sendCommand("ignored")).rejects.toThrow("timeout");
    await next();
    await timedOut;
    expect(connection.isConnected).toBe(true);
    const rejected = expect(connection.sendCommand("bad")).rejects.toThrow("not supported");
    const request = decodeOpack((await next()).subarray(4)) as Record<string, unknown>;
    socket.write(frame(8, encodeOpack({ _t: 3, _x: request._x, _ec: 1, _em: "not supported" })));
    await rejected;
  });

  it("rejects pending authentication and commands on explicit close and remote disconnect", async () => {
    const { connection, socket, next } = await peer();
    const auth = expect(connection.exchange(5, Buffer.from([1]))).rejects.toThrow("closed");
    const command = expect(connection.sendCommand("pending")).rejects.toThrow("closed");
    await next();
    await connection.close();
    await Promise.all([auth, command]);
    expect(connection.isConnected).toBe(false);
    await expect(connection.sendEvent("closed")).rejects.toThrow("not connected");
    socket.destroy();
    const other = await peer();
    const lost = expect(other.connection.sendCommand("pending")).rejects.toThrow("closed");
    await other.next();
    other.socket.destroy();
    await lost;
  });

  it("closes an expired auth exchange so a late reply cannot fulfill another one", async () => {
    const { connection, next } = await peer(30);
    const pending = expect(connection.exchange(5, Buffer.from([1]))).rejects.toThrow("timeout");
    await next();
    await pending;
    expect(connection.isConnected).toBe(false);
  });
});
