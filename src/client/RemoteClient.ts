import { EventEmitter } from "node:events";
import { AtvJsBridge } from "../bridge/AtvJsBridge.js";
import type { AppleTvBridge, AppleTvConnection, AppleTvCredentials } from "../bridge/types.js";
import { normalizeRemoteKeyName, type RemoteKeyName } from "../codec/remote.js";

export type RemoteClientOptions = {
  host: string;
  identifier?: string;
  name?: string;
  credentials?: AppleTvCredentials;
  bridge?: AppleTvBridge;
};

export class RemoteClient extends EventEmitter {
  private readonly bridge: AppleTvBridge;
  private readonly options: RemoteClientOptions;
  private connection?: AppleTvConnection;

  constructor(options: RemoteClientOptions) {
    super();
    this.options = options;
    this.bridge = options.bridge ?? new AtvJsBridge();
  }

  async connect(): Promise<void> {
    this.connection = await this.bridge.connect(this.options);
    this.emit("ready");
  }

  async command(key: RemoteKeyName | string): Promise<void> {
    const normalized = typeof key === "string" ? normalizeRemoteKeyName(key) : key;
    await this.requireConnection().sendKey(normalized);
    this.emit("sent", { type: "key", key: normalized });
  }

  async commandDownUp(key: RemoteKeyName | string, delayMs = 80): Promise<void> {
    await this.keyDown(key);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await this.keyUp(key);
  }

  async keyDown(key: RemoteKeyName | string): Promise<void> {
    const normalized = typeof key === "string" ? normalizeRemoteKeyName(key) : key;
    await this.requireConnection().sendKeyDown(normalized);
    this.emit("sent", { type: "key-down", key: normalized });
  }

  async keyUp(key: RemoteKeyName | string): Promise<void> {
    const normalized = typeof key === "string" ? normalizeRemoteKeyName(key) : key;
    await this.requireConnection().sendKeyUp(normalized);
    this.emit("sent", { type: "key-up", key: normalized });
  }

  async text(text: string): Promise<void> {
    await this.requireConnection().inputText(text);
    this.emit("sent", { type: "text", text });
  }

  async getText(): Promise<string | undefined> {
    return await this.requireConnection().getText();
  }

  async keyboardFocusState(): Promise<"focused" | "unfocused" | "unknown"> {
    return await this.requireConnection().getKeyboardFocusState();
  }

  async isConnected(): Promise<boolean> {
    return this.connection ? await this.connection.isConnected() : false;
  }

  async close(): Promise<void> {
    await this.connection?.disconnect();
    this.connection = undefined;
    this.emit("close");
  }

  private requireConnection(): AppleTvConnection {
    if (!this.connection) throw new Error("Apple TV remote is not connected");
    return this.connection;
  }
}
