export type AppleTvCredentials = {
  identifier?: string;
  airplay?: string;
  companion?: string;
};

export type AppleTvKeyName =
  | "up"
  | "down"
  | "left"
  | "right"
  | "select"
  | "menu"
  | "topMenu"
  | "home"
  | "homeHold"
  | "power"
  | "search"
  | "play"
  | "pause"
  | "playPause"
  | "next"
  | "previous"
  | "volumeUp"
  | "volumeDown"
  | "mute"
  | "skipForward"
  | "skipBackward";

export type AppleTvDiscoveryResult = {
  id: string;
  identifier?: string;
  name: string;
  host: string;
  port?: number;
  model?: string;
  addresses: string[];
  txt: Record<string, string | true>;
};

export type DiscoverAppleTvOptions = {
  timeoutMs?: number;
};

export type AppleTvPairingResult = {
  paired: boolean;
  status: "ok" | "bad-pin" | "error" | "unknown" | "awaiting-next-pin";
  credentials?: AppleTvCredentials;
  currentProtocol?: "airplay" | "companion";
  nextProtocol?: "airplay" | "companion";
  message?: string;
};

export type AppleTvPairingHandshake = {
  serviceName: string;
  deviceName?: string;
  protocols: Array<"airplay" | "companion">;
};

export type AppleTvPairingDriver = {
  start(): Promise<AppleTvPairingHandshake>;
  submitPin(pin: string): Promise<AppleTvPairingResult>;
  close(): Promise<void>;
};

export type AppleTvConnection = {
  sendKey(key: AppleTvKeyName): Promise<void>;
  sendKeyDown(key: AppleTvKeyName): Promise<void>;
  sendKeyUp(key: AppleTvKeyName): Promise<void>;
  assistant(): Promise<void>;
  voiceStart(): Promise<void>;
  voiceStop(): Promise<void>;
  voiceStreamPcm(samples: Uint8Array): Promise<void>;
  inputText(text: string): Promise<void>;
  getText(): Promise<string | undefined>;
  getKeyboardFocusState(): Promise<"focused" | "unfocused" | "unknown">;
  isConnected(): Promise<boolean>;
  disconnect(): Promise<void>;
};

export type CreateAppleTvPairingOptions = {
  host: string;
  identifier?: string;
  name?: string;
  credentials?: AppleTvCredentials;
};

export type CreateAppleTvConnectionOptions = {
  host: string;
  identifier?: string;
  name?: string;
  credentials?: AppleTvCredentials;
};

export interface AppleTvBridge {
  discover(options?: DiscoverAppleTvOptions): Promise<AppleTvDiscoveryResult[]>;
  createPairing(options: CreateAppleTvPairingOptions): Promise<AppleTvPairingDriver>;
  connect(options: CreateAppleTvConnectionOptions): Promise<AppleTvConnection>;
}
