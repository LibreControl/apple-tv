import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { expect } from "vitest";
import { decodePlist, encodePlist, PlistUid } from "../../src/codec/bplist.js";
import { decodeOpack, encodeOpack } from "../../src/codec/opack.js";
import { decodeTlv, encodeTlv } from "../../src/codec/tlv.js";
import { serializeCredentials } from "../../src/protocol/auth.js";
import {
  hkdf,
  open,
  publicFromSeed,
  seal,
  sharedX25519,
  signEd25519,
  verifyEd25519,
} from "../../src/protocol/crypto.js";
import { accessoryId, accessoryKey, seed, setupPeer } from "./auth-peer.js";
import { decrypt, encrypted, frame } from "./companion-wire.js";

type Dictionary = Record<string, unknown>;
export type PeerSession = {
  socket: Socket;
  authenticated: boolean;
  received: bigint;
  sent: bigint;
  initialization: string[];
  held: Set<number>;
  pending: string[];
};
const initialization = [
  "_systemInfo",
  "_touchStart",
  "_sessionStart",
  "TVRCSessionStart",
  "_tiStart",
  "FetchAttentionState",
  "_interest",
];

// A behavioral receiver, not a forwarding mock. It owns UI/media/keyboard state,
// validates authentication and session order, and accepts only legal HID edges.
export class AppleTvPeer extends EventEmitter {
  readonly sessions: PeerSession[] = [];
  readonly controllers = new Map<string, Buffer>();
  readonly state = {
    screen: "home",
    cursor: 0,
    row: 2,
    playing: false,
    position: 0,
    track: 0,
    volume: 20,
    focused: true,
    text: "initial text",
    activations: 0,
    power: true,
  };
  readonly uuid = Buffer.alloc(16, 0x77);
  readonly blocked = new Set<string>();
  readonly errors: unknown[] = [];
  readonly closed: PeerSession[] = [];
  readonly clientSeed = Buffer.alloc(32, 13);
  readonly clientId = Buffer.from("controller");
  readonly credentials = {
    airplay: "separately-paired-airplay",
    companion: serializeCredentials({
      ltpk: accessoryKey,
      ltsk: this.clientSeed,
      atvId: accessoryId,
      clientId: this.clientId,
    }),
  };
  private readonly sockets = new Set<Socket>();
  private readonly tcp = createServer((socket) => this.accept(socket));
  private readonly http = createHttpServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/pair-pin-start") {
        response.end();
        return;
      }
      void this.airplaySetup(Buffer.concat(chunks)).then(
        (payload) => response.end(payload),
        (error: unknown) => {
          this.errors.push(error);
          response.destroy();
        },
      );
    });
  });
  private readonly airplaySetup = setupPeer();

  constructor() {
    super();
    this.controllers.set(this.clientId.toString("hex"), publicFromSeed("ed25519", this.clientSeed));
  }

  async start() {
    this.tcp.listen(0, "127.0.0.1");
    await once(this.tcp, "listening");
    this.http.listen(0, "127.0.0.1");
    await once(this.http, "listening");
    return {
      name: "Loopback Apple TV",
      address: "127.0.0.1",
      port: (this.tcp.address() as AddressInfo).port,
      airplayPort: (this.http.address() as AddressInfo).port,
      identifier: "AA:BB:CC:DD:EE:FF",
      model: "J305AP",
      properties: {},
      addresses: ["127.0.0.1"],
    };
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    this.http.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => this.tcp.close(() => resolve())),
      new Promise<void>((resolve) => this.http.close(() => resolve())),
    ]);
  }

  async until(predicate: () => boolean) {
    while (!predicate()) {
      if (this.errors.length) throw this.errors[0];
      await once(this, "change");
    }
    if (this.errors.length) throw this.errors[0];
  }

  private accept(socket: Socket) {
    this.sockets.add(socket);
    const session: PeerSession = {
      socket,
      authenticated: false,
      received: 0n,
      sent: 0n,
      initialization: [],
      held: new Set(),
      pending: [],
    };
    socket.setNoDelay(true);
    this.sessions.push(session);
    socket.on("error", () => undefined);
    socket.once("close", () => {
      this.sockets.delete(socket);
      session.held.clear();
      this.closed.push(session);
      this.emit("change");
    });
    const setup = setupPeer(false, (id, key) => this.controllers.set(id.toString("hex"), key));
    const ephemeral = Buffer.alloc(32, 17 + this.sessions.length);
    const peerPublic = publicFromSeed("x25519", ephemeral);
    let clientPublic: Buffer;
    let verifyKey: Buffer;
    let shared: Buffer;
    let inputKey: Buffer;
    let outputKey: Buffer;
    let buffered = Buffer.alloc(0);
    let chain = Promise.resolve();
    const process = async (packet: Buffer) => {
      const type = packet[0];
      if (type === 3 || type === 4) {
        const envelope = decodeOpack(packet.subarray(4)) as Dictionary;
        expect(envelope._pwTy).toBe(1);
        const payload = envelope._pd as Buffer;
        expect(type).toBe(decodeTlv(payload).get(6)![0] === 1 ? 3 : 4);
        socket.write(frame(4, encodeOpack({ _pd: await setup(payload) })));
        return;
      }
      if (type === 5 || type === 6) {
        const envelope = decodeOpack(packet.subarray(4)) as Dictionary;
        const request = decodeTlv(envelope._pd as Buffer);
        if (type === 5) {
          expect(session.authenticated).toBe(false);
          expect(envelope._auTy).toBe(4);
          expect(request.get(6)).toEqual(Buffer.from([1]));
          clientPublic = request.get(3)!;
          shared = sharedX25519(ephemeral, clientPublic);
          verifyKey = hkdf(shared, "Pair-Verify-Encrypt-Salt", "Pair-Verify-Encrypt-Info");
          socket.write(
            frame(
              6,
              encodeOpack({
                _pd: encodeTlv({
                  6: 2,
                  3: peerPublic,
                  5: seal(
                    verifyKey,
                    Buffer.from("PV-Msg02"),
                    encodeTlv({
                      1: accessoryId,
                      10: signEd25519(seed, Buffer.concat([peerPublic, accessoryId, clientPublic])),
                    }),
                  ),
                }),
              }),
            ),
          );
        } else {
          expect(request.get(6)).toEqual(Buffer.from([3]));
          const identity = decodeTlv(open(verifyKey, Buffer.from("PV-Msg03"), request.get(5)!));
          const id = identity.get(1)!;
          const key = this.controllers.get(id.toString("hex"));
          expect(key).toBeDefined();
          verifyEd25519(key!, Buffer.concat([clientPublic, id, peerPublic]), identity.get(10)!);
          socket.write(frame(6, encodeOpack({ _pd: encodeTlv({ 6: 4 }) })));
          inputKey = hkdf(shared, "", "ClientEncrypt-main");
          outputKey = hkdf(shared, "", "ServerEncrypt-main");
          session.authenticated = true;
        }
        return;
      }
      expect(type).toBe(8);
      expect(session.authenticated).toBe(true);
      // Independent fixture pins Companion's nonce counter at byte zero.
      const nonce = Buffer.alloc(12);
      nonce.writeBigUInt64LE(session.received++, 0);
      const message = decrypt(packet, inputKey, nonce);
      const id = message._i as string;
      const content = (message._c ?? {}) as Dictionary;
      let result: Dictionary = {};
      if (session.initialization.length < initialization.length) {
        expect(id).toBe(initialization[session.initialization.length]);
        session.initialization.push(id);
        if (id === "_systemInfo") expect(content._idsID).toBeInstanceOf(Buffer);
        if (id === "_touchStart") expect(content).toMatchObject({ _height: 1000, _width: 1000 });
        if (id === "_sessionStart") expect(content._srvT).toBe("com.apple.tvremoteservices");
        if (id === "TVRCSessionStart") expect(content.ProtocolVersionKey).toBe("1.2");
        if (id === "_interest") expect(content._regEvents).toEqual(["_iMC"]);
      } else if (this.blocked.has(id)) {
        session.pending.push(id);
        this.emit("change");
        return;
      } else {
        result = this.apply(session, id, content);
      }
      if (message._t === 2) {
        socket.write(
          encrypted(encodeOpack({ _t: 3, _x: message._x, _c: result }), outputKey, session.sent++),
        );
      } else expect(message._t).toBe(1);
      this.emit("change");
    };
    socket.on("data", (data: Buffer) => {
      buffered = Buffer.concat([buffered, data]);
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUIntBE(1, 3)) {
        const size = 4 + buffered.readUIntBE(1, 3);
        const packet = buffered.subarray(0, size);
        buffered = buffered.subarray(size);
        chain = chain
          .then(() => process(packet))
          .catch((error: unknown) => {
            this.errors.push(error);
            socket.destroy();
            this.emit("change");
          });
      }
    });
  }

  private apply(session: PeerSession, id: string, content: Dictionary): Dictionary {
    if (id === "_hidC") {
      const code = content._hidC as number;
      if (content._hBtS === 1) {
        expect(session.held.has(code)).toBe(false);
        session.held.add(code);
        if (code === 1) this.state.row--;
        if (code === 2) this.state.row++;
        if (code === 3) this.state.cursor--;
        if (code === 4) this.state.cursor++;
        if (code === 6) {
          this.state.activations++;
          this.state.screen = "photos";
        }
        if (code === 5 || code === 7) this.state.screen = "home";
        if (code === 8) this.state.volume++;
        if (code === 9) this.state.volume--;
        if (code === 12) this.state.power = !this.state.power;
        if (code === 14) this.state.playing = !this.state.playing;
      } else {
        expect(content._hBtS).toBe(2);
        expect(session.held.delete(code)).toBe(true);
      }
    } else if (id === "_mcc") {
      switch (content._mcc) {
        case 1:
          this.state.playing = true;
          break;
        case 2:
          this.state.playing = false;
          break;
        case 3:
          this.state.track++;
          this.state.position = 0;
          break;
        case 4:
          this.state.position = 0;
          break;
        case 7:
          this.state.position = Math.max(0, this.state.position + (content._skpS as number));
          break;
        default:
          throw new Error(`Unexpected media command ${String(content._mcc)}`);
      }
    } else if (id === "_tiStart") {
      if (this.state.focused)
        return {
          _tiD: encodePlist({
            $version: 100000,
            $archiver: "NSKeyedArchiver",
            $top: { sessionUUID: new PlistUid(1), documentState: new PlistUid(2) },
            $objects: ["$null", this.uuid, { docSt: { contextBeforeInput: this.state.text } }],
          }),
        };
    } else if (id === "_tiC") {
      expect(this.state.focused).toBe(true);
      expect(content._tiV).toBe(1);
      const archive = decodePlist(content._tiD as Buffer) as Dictionary;
      expect(archive.$archiver).toBe("RTIKeyedArchiver");
      const objects = archive.$objects as unknown[];
      const resolve = (value: unknown): unknown =>
        value instanceof PlistUid ? objects[value.value] : value;
      const operation = resolve((archive.$top as Dictionary).textOperations) as Dictionary;
      const target = resolve(operation.targetSessionUUID) as Dictionary;
      expect(target["NS.uuidbytes"]).toEqual(this.uuid);
      if (operation.textToAssert !== undefined) {
        expect(resolve(operation.textToAssert)).toBe("");
        this.state.text = "";
      }
      const output = resolve(operation.keyboardOutput) as Dictionary;
      if (output.insertionText !== undefined)
        this.state.text += resolve(output.insertionText) as string;
    } else if (id !== "_tiStop") throw new Error(`Unexpected receiver command ${id}`);
    return {};
  }
}
