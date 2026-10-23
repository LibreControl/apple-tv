import { EventEmitter } from "node:events";
import { NativeAppleTvBridge } from "../bridge/NativeAppleTvBridge.js";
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
  private voiceActive = false;

  constructor(options: RemoteClientOptions) {
    super();
    this.options = options;
    this.bridge = options.bridge ?? new NativeAppleTvBridge();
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

  async assistant(): Promise<void> {
    await this.requireConnection().assistant();
    this.emit("sent", { type: "assistant" });
  }

  async voiceBegin(): Promise<void> {
    await this.requireConnection().voiceStart();
    this.voiceActive = true;
    this.emit("sent", { type: "voice-start" });
  }

  async voiceEnd(): Promise<void> {
    await this.requireConnection().voiceStop();
    this.voiceActive = false;
    this.emit("sent", { type: "voice-stop" });
  }

  async voiceStreamPcm(samples: Uint8Array): Promise<void> {
    if (!this.voiceActive) {
      throw new Error("voice session has not started; run voiceBegin first");
    }
    await this.requireConnection().voiceStreamPcm(samples);
    this.emit("sent", { type: "voice-payload", bytes: samples.length });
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
    this.voiceActive = false;
    this.emit("close");
  }

  private requireConnection(): AppleTvConnection {
    if (!this.connection) throw new Error("Apple TV remote is not connected");
    return this.connection;
  }
}
