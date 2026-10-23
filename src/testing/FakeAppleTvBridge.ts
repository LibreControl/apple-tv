import type {
  AppleTvBridge,
  AppleTvConnection,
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
  private pairingStage: "idle" | "airplay" | "companion" = "idle";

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
      start: async () => {
        this.pairingStage = "airplay";
        return {
          serviceName: "apple-tv",
          deviceName: options.name,
          protocols: ["airplay", "companion"],
        };
      },
      submitPin: async (pin): Promise<AppleTvPairingResult> => {
        if (this.pairingStage === "airplay") {
          if (pin !== this.pairingCode) {
            this.pairingStage = "idle";
            this.paired = false;
            return {
              paired: false,
              status: "bad-pin",
              currentProtocol: "airplay",
              message: "wrong PIN for AirPlay pairing; restart pairing",
            };
          }
          this.pairingStage = "companion";
          return {
            paired: false,
            status: "awaiting-next-pin",
            currentProtocol: "airplay",
            nextProtocol: "companion",
            credentials: {
              identifier: options.identifier ?? options.host,
              airplay: `airplay:${pin}`,
            },
            message: "AirPlay paired; enter the Companion PIN shown on the Apple TV",
          };
        }

        this.paired = pin === this.pairingCode;
        this.pairingStage = "idle";
        return {
          paired: this.paired,
          status: this.paired ? "ok" : "bad-pin",
          currentProtocol: "companion",
          credentials: this.paired
            ? {
                identifier: options.identifier ?? options.host,
                airplay: `airplay:${this.pairingCode}`,
                companion: `companion:${pin}`,
              }
            : undefined,
          message: this.paired ? undefined : "wrong PIN for Companion pairing; restart pairing",
        };
      },
      close: async () => {
        this.pairingStage = "idle";
      },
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
      assistant: async () => {
        this.sent.push({ type: "assistant" });
      },
      voiceStart: async () => {
        this.sent.push({ type: "voice-start" });
      },
      voiceStop: async () => {
        this.sent.push({ type: "voice-stop" });
      },
      voiceStreamPcm: async (samples) => {
        void samples;
        this.sent.push({ type: "voice-payload" });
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
