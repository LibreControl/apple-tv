import { NativeAppleTvBridge } from "../bridge/NativeAppleTvBridge.js";
import type {
  AppleTvBridge,
  AppleTvCredentials,
  AppleTvPairingDriver,
  AppleTvPairingHandshake,
  AppleTvPairingResult,
} from "../bridge/types.js";

export type PairingClientOptions = {
  host: string;
  identifier?: string;
  name?: string;
  credentials?: AppleTvCredentials;
  bridge?: AppleTvBridge;
};

export class PairingClient {
  private readonly bridge: AppleTvBridge;
  private readonly options: PairingClientOptions;
  private pairing?: AppleTvPairingDriver;

  constructor(options: PairingClientOptions) {
    this.options = options;
    this.bridge = options.bridge ?? new NativeAppleTvBridge();
  }

  async start(): Promise<AppleTvPairingHandshake> {
    this.pairing = await this.bridge.createPairing(this.options);
    return await this.pairing.start();
  }

  async submitCode(code: string): Promise<AppleTvPairingResult> {
    if (!this.pairing) throw new Error("pairing has not been started");
    return await this.pairing.submitPin(code.trim());
  }

  async close(): Promise<void> {
    await this.pairing?.close();
    this.pairing = undefined;
  }
}
