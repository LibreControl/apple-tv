import type {
  AppleTvBridge,
  AppleTvConnection,
  AppleTvCredentials,
  AppleTvDiscoveryResult,
  AppleTvKeyName,
  AppleTvPairingDriver,
  AppleTvPairingResult,
  CreateAppleTvConnectionOptions,
  CreateAppleTvPairingOptions,
} from "../bridge/types.js";

export class FakeAppleTvBridge implements AppleTvBridge {
  readonly discoveryResults: AppleTvDiscoveryResult[];
  readonly sent: Array<{ type: string; key?: AppleTvKeyName; text?: string }> = [];
  pairingCode: string;
  paired = false;
  connected = false;
  textValue = "";

  constructor(options: { discoveryResults?: AppleTvDiscoveryResult[]; pairingCode?: string } = {}) {
    this.discoveryResults = options.discoveryResults ?? [
      {
        id: "living-room",
        identifier: "living-room",
        name: "Living Room",
        host: "192.168.1.20",
        port: 7000,
        model: "AppleTV11,1",
        addresses: ["192.168.1.20"],
        txt: {},
      },
    ];
    this.pairingCode = options.pairingCode ?? "1234";
  }

  async discover(): Promise<AppleTvDiscoveryResult[]> {
    return this.discoveryResults;
  }

  async createPairing(options: CreateAppleTvPairingOptions): Promise<AppleTvPairingDriver> {
    return {
      start: async () => ({
        serviceName: "apple-tv",
        deviceName: options.name,
        protocols: ["airplay", "companion"],
      }),
      submitPin: async (pin): Promise<AppleTvPairingResult> => {
        this.paired = pin === this.pairingCode;
        const credentials: AppleTvCredentials | undefined = this.paired
          ? {
              identifier: options.identifier ?? options.host,
              airplay: `airplay:${pin}`,
              companion: `companion:${pin}`,
            }
          : undefined;
        return {
          paired: this.paired,
          status: this.paired ? "ok" : "bad-pin",
          credentials,
        };
      },
      close: async () => undefined,
    };
  }

  async connect(_options: CreateAppleTvConnectionOptions): Promise<AppleTvConnection> {
    void _options;
    this.connected = true;
    return {
      sendKey: async (key) => {
        this.sent.push({ type: "key", key });
      },
      sendKeyDown: async (key) => {
        this.sent.push({ type: "key-down", key });
      },
      sendKeyUp: async (key) => {
        this.sent.push({ type: "key-up", key });
      },
      inputText: async (text) => {
        this.textValue = text;
        this.sent.push({ type: "text", text });
      },
      getText: async () => this.textValue,
      getKeyboardFocusState: async () => "focused",
      isConnected: async () => this.connected,
      disconnect: async () => {
        this.connected = false;
      },
    };
  }
}

export function createFakeAppleTvBridge(options?: {
  discoveryResults?: AppleTvDiscoveryResult[];
  pairingCode?: string;
}): FakeAppleTvBridge {
  return new FakeAppleTvBridge(options);
}
