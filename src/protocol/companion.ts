import { createCipheriv, createDecipheriv, randomInt } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { decodeOpack, encodeOpack } from "../codec/opack.js";

export const CompanionFrame = {
  PairSetupStart: 3,
  PairSetupNext: 4,
  PairVerifyStart: 5,
  PairVerifyNext: 6,
  UnencryptedOpack: 7,
  EncryptedOpack: 8,
  PlainOpack: 9,
} as const;
type Pending<T> = { resolve(value: T): void; reject(error: Error): void; timer: NodeJS.Timeout };
const MaxPayload = 0xffffff;

export class CompanionConnection {
  private socket?: Socket;
  private connecting?: Promise<void>;
  private connected = false;
  private buffer: Buffer = Buffer.alloc(0);
  private writeKey?: Buffer;
  private readKey?: Buffer;
  private writeCounter = 0n;
  private readCounter = 0n;
  private xid = randomInt(0x10000);
  private readonly commands = new Map<number, Pending<Record<string, unknown>>>();
  private readonly exchanges = new Map<number, Pending<Buffer>>();
  private readonly listeners = new Set<
    (identifier: string, content: Record<string, unknown>) => void
  >();

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs = 5_000,
  ) {}

  get isConnected(): boolean {
    return this.connected;
  }

  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      const timer = setTimeout(
        () => this.fail(new Error("Companion connection timeout")),
        this.timeoutMs,
      );
      const finish = (error?: Error) => {
        clearTimeout(timer);
        socket.off("connect", onConnect);
        socket.off("error", onError);
        socket.off("close", onClose);
        if (error) reject(error);
        else resolve();
      };
      const onConnect = () => {
        this.connected = true;
        finish();
      };
      const onError = (error: Error) => finish(error);
      const onClose = () => finish(new Error("Companion connection closed"));
      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("close", onClose);
      socket.on("data", (data: Buffer) => {
        if (this.socket !== socket) return;
        try {
          this.receive(data);
        } catch (error) {
          this.fail(asError(error));
        }
      });
      socket.on("error", (error) => {
        if (this.socket === socket) this.fail(error);
      });
      socket.on("close", () => {
        if (this.socket === socket) this.fail(new Error("Companion connection closed"));
      });
      socket.setNoDelay(true);
    }).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  enableEncryption(writeKey: Buffer, readKey: Buffer): void {
    if (writeKey.length !== 32 || readKey.length !== 32)
      throw new Error("Invalid Companion encryption key length");
    if (this.writeKey || this.readKey) throw new Error("Companion encryption is already enabled");
    this.writeKey = Buffer.from(writeKey);
    this.readKey = Buffer.from(readKey);
    this.writeCounter = this.readCounter = 0n;
  }

  exchange(frameType: number, payload: Buffer): Promise<Buffer> {
    const responseType = frameType === 3 || frameType === 5 ? frameType + 1 : frameType;
    if (this.exchanges.has(responseType))
      return Promise.reject(new Error("Companion auth exchange already pending"));
    return this.request(
      this.exchanges,
      responseType,
      () => this.send(frameType, payload),
      "Companion authentication timeout",
      true,
    );
  }

  sendCommand(
    identifier: string,
    content: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const xid = this.xid++;
    return this.request(
      this.commands,
      xid,
      () => this.send(8, encodeOpack({ _i: identifier, _t: 2, _c: content, _x: xid })),
      `Companion command ${identifier} timeout`,
    );
  }

  async sendEvent(identifier: string, content: Record<string, unknown> = {}): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.send(8, encodeOpack({ _i: identifier, _t: 1, _c: content, _x: this.xid++ }), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  onEvent(listener: (identifier: string, content: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.fail(new Error("Companion connection closed"));
    this.listeners.clear();
  }

  private request<T>(
    map: Map<number, Pending<T>>,
    key: number,
    send: () => void,
    message: string,
    terminal = false,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        map.delete(key);
        reject(new Error(message));
        // A late authentication response cannot safely be matched to another exchange.
        if (terminal) this.fail(new Error(message));
      }, this.timeoutMs);
      map.set(key, { resolve, reject, timer });
      try {
        send();
      } catch (error) {
        clearTimeout(timer);
        map.delete(key);
        reject(asError(error));
      }
    });
  }

  private send(type: number, payload: Buffer, complete?: (error?: Error | null) => void): void {
    if (!this.socket || !this.connected) throw new Error("Companion is not connected");
    if (!Number.isInteger(type) || type < 0 || type > 255)
      throw new Error("Invalid Companion frame type");
    const encrypted = Boolean(this.writeKey && payload.length);
    const length = payload.length + (encrypted ? 16 : 0);
    if (length > MaxPayload) throw new Error("Companion frame exceeds maximum length");
    const header = Buffer.alloc(4);
    header[0] = type;
    header.writeUIntBE(length, 1, 3);
    if (encrypted) {
      const cipher = createCipheriv(
        "chacha20-poly1305",
        this.writeKey!,
        nonce(this.writeCounter++),
        { authTagLength: 16 },
      );
      cipher.setAAD(header, { plaintextLength: payload.length });
      payload = Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
    }
    const socket = this.socket;
    socket.write(Buffer.concat([header, payload]), (error) => {
      if (error && this.socket === socket) this.fail(error);
      complete?.(error);
    });
  }

  private receive(data: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUIntBE(1, 3);
      if (this.buffer.length < length + 4) return;
      const header = this.buffer.subarray(0, 4);
      let payload = this.buffer.subarray(4, length + 4);
      this.buffer = this.buffer.subarray(length + 4);
      if (this.readKey && payload.length) {
        if (payload.length < 16) throw new Error("Truncated encrypted Companion frame");
        const decipher = createDecipheriv(
          "chacha20-poly1305",
          this.readKey,
          nonce(this.readCounter++),
          { authTagLength: 16 },
        );
        decipher.setAAD(header, { plaintextLength: payload.length - 16 });
        decipher.setAuthTag(payload.subarray(-16));
        payload = Buffer.concat([decipher.update(payload.subarray(0, -16)), decipher.final()]);
      }
      const pending = this.exchanges.get(header[0]);
      if (pending) {
        clearTimeout(pending.timer);
        this.exchanges.delete(header[0]);
        pending.resolve(payload);
      } else if ([7, 8, 9].includes(header[0]) && payload.length) {
        const message = record(decodeOpack(payload));
        if (message._t === 3 && typeof message._x === "number") {
          const command = this.commands.get(message._x);
          if (!command) continue;
          clearTimeout(command.timer);
          this.commands.delete(message._x);
          if (message._em !== undefined || (message._ec !== undefined && message._ec !== 0)) {
            command.reject(
              new Error(`Companion command failed: ${String(message._em ?? message._ec)}`),
            );
          } else command.resolve(message);
        } else if (message._t === 1 && typeof message._i === "string") {
          const content = message._c === undefined ? {} : record(message._c);
          for (const listener of this.listeners) {
            try {
              listener(message._i, content);
            } catch {
              /* User listeners cannot corrupt framing. */
            }
          }
        }
      }
    }
  }

  private fail(error: Error): void {
    this.connected = false;
    const socket = this.socket;
    this.socket = undefined;
    socket?.destroy();
    this.buffer = Buffer.alloc(0);
    this.writeKey?.fill(0);
    this.readKey?.fill(0);
    this.writeKey = this.readKey = undefined;
    for (const pending of this.commands.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const pending of this.exchanges.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.commands.clear();
    this.exchanges.clear();
  }
}

function nonce(counter: bigint): Buffer {
  const result = Buffer.alloc(12);
  result.writeBigUInt64LE(counter, 0);
  return result;
}
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Buffer.isBuffer(value))
    throw new Error("Invalid Companion dictionary");
  return value as Record<string, unknown>;
}
