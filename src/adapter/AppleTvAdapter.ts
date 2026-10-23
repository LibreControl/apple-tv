import { PairingClient } from "../client/PairingClient.js";
import { RemoteClient } from "../client/RemoteClient.js";
import type { AppleTvBridge, AppleTvCredentials, AppleTvPairingResult } from "../bridge/types.js";
import type { RemoteKeyName } from "../codec/remote.js";

export type AppleTvDeviceConfig = {
  id?: string;
  identifier?: string;
  name?: string;
  host: string;
  credentials?: AppleTvCredentials;
  bridge?: AppleTvBridge;
};

export type AppleTvPairingSession = {
  serviceName: string;
  protocols: Array<"airplay" | "companion">;
  submitCode(code: string): Promise<AppleTvPairingResult>;
  close(): Promise<void>;
};

export class AppleTvDevice {
  readonly id: string;
  readonly identifier?: string;
  readonly name: string;
  readonly host: string;
  private credentials?: AppleTvCredentials;
  private readonly bridge?: AppleTvBridge;
  private remote?: RemoteClient;

  constructor(config: AppleTvDeviceConfig) {
    this.host = config.host;
    this.id = config.id ?? config.identifier ?? config.host;
    this.identifier = config.identifier;
    this.name = config.name ?? `Apple TV ${config.host}`;
    this.credentials = config.credentials;
    this.bridge = config.bridge;
  }

  getCredentials(): AppleTvCredentials | undefined {
    return this.credentials;
  }

  async startPairing(): Promise<AppleTvPairingSession> {
    const client = new PairingClient({
      host: this.host,
      identifier: this.identifier,
      name: this.name,
      credentials: this.credentials,
      bridge: this.bridge,
    });
    const handshake = await client.start();

    return {
      serviceName: handshake.serviceName,
      protocols: handshake.protocols,
      submitCode: async (code) => {
        const result = await client.submitCode(code);
        if (result.paired && result.credentials) this.credentials = result.credentials;
        return result;
      },
      close: () => client.close(),
    };
  }

  async connect(): Promise<void> {
    this.remote = new RemoteClient({
      host: this.host,
      identifier: this.identifier,
      name: this.name,
      credentials: this.credentials,
      bridge: this.bridge,
    });
    await this.remote.connect();
  }

  async disconnect(): Promise<void> {
    await this.remote?.close();
    this.remote = undefined;
  }

  async sendKey(key: RemoteKeyName | string): Promise<void> {
    await this.requireRemote().command(key);
  }

  async sendKeyDown(key: RemoteKeyName | string): Promise<void> {
    await this.requireRemote().keyDown(key);
  }

  async sendKeyUp(key: RemoteKeyName | string): Promise<void> {
    await this.requireRemote().keyUp(key);
  }

  async inputText(text: string): Promise<void> {
    await this.requireRemote().text(text);
  }

  async assistant(): Promise<void> {
    await this.requireRemote().assistant();
  }

  async voiceStart(): Promise<void> {
    await this.requireRemote().voiceBegin();
  }

  async voiceStop(): Promise<void> {
    await this.requireRemote().voiceEnd();
  }

  async voiceStreamPcm(samples: Uint8Array): Promise<void> {
    await this.requireRemote().voiceStreamPcm(samples);
  }

  async getText(): Promise<string | undefined> {
    return await this.requireRemote().getText();
  }

  private requireRemote(): RemoteClient {
    if (!this.remote) throw new Error("Apple TV device is not connected");
    return this.remote;
  }
}

export class AppleTvAdapter {
  readonly id = "apple-tv";
  readonly displayName = "Apple TV";

  createDevice(config: AppleTvDeviceConfig): AppleTvDevice {
    return new AppleTvDevice(config);
  }
}

export function createAppleTv(config: AppleTvDeviceConfig): AppleTvDevice {
  return new AppleTvDevice(config);
}
