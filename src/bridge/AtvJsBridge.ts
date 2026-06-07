import type {
  AppleTvBridge,
  AppleTvConnection,
  AppleTvCredentials,
  AppleTvDiscoveryResult,
  AppleTvKeyName,
  AppleTvPairingDriver,
  CreateAppleTvConnectionOptions,
  CreateAppleTvPairingOptions,
  DiscoverAppleTvOptions,
} from "./types.js";

type AtvJsModule = Record<string, unknown>;

type AtvJsDevice = {
  name: string;
  address: string;
  port: number;
  airplayPort: number;
  identifier: string;
  model: string;
  properties: Record<string, string>;
};

type AtvJsCredentials = {
  airplay: string;
  companion: string;
};

type AtvJsConnection = {
  protocol: unknown;
};

type PairingState = {
  protocol: "airplay" | "companion";
  session: unknown;
};

const DefaultCompanionPort = 49152;
const DefaultAirPlayPort = 7000;

export class AtvJsBridge implements AppleTvBridge {
  async discover(options: DiscoverAppleTvOptions = {}): Promise<AppleTvDiscoveryResult[]> {
    const module = await loadAtvJs();
    const scan = requireFunction(module, "scan");
    const devices = await scan(options.timeoutMs ?? 5_000);
    if (!Array.isArray(devices)) return [];
    return devices.map((device) => normalizeDiscovery(device as AtvJsDevice));
  }

  async createPairing(options: CreateAppleTvPairingOptions): Promise<AppleTvPairingDriver> {
    const module = await loadAtvJs();
    const startAirPlayPairing = requireFunction(module, "startAirPlayPairing");
    const finishAirPlayPairing = requireFunction(module, "finishAirPlayPairing");
    const startCompanionPairing = requireFunction(module, "startCompanionPairing");
    const finishCompanionPairing = requireFunction(module, "finishCompanionPairing");
    const serializeCredentials = requireSyncFunction(module, "serializeCredentials");

    let pairing: PairingState | undefined;
    let credentials: AppleTvCredentials = {
      ...options.credentials,
      identifier: options.identifier,
    };
    let resolvedDevice: AtvJsDevice | undefined;

    return {
      start: async () => {
        if (!resolvedDevice) {
          resolvedDevice = await resolveDevice(module, options);
        }
        if (!pairing) {
          pairing = {
            protocol: "airplay",
            session: await startAirPlayPairing(resolvedDevice),
          };
        }
        return {
          serviceName: "apple-tv",
          deviceName: resolvedDevice.name,
          protocols: ["airplay", "companion"],
        };
      },
      submitPin: async (pin) => {
        if (!pairing || !resolvedDevice) {
          throw new Error("pairing has not been started");
        }

        const displayName = options.name ?? "librecontrol-apple-tv";
        const activeProtocol = pairing.protocol;

        try {
          if (activeProtocol === "airplay") {
            const raw = await finishAirPlayPairing(pairing.session, pin, displayName);
            credentials = {
              ...credentials,
              airplay: serializeCredentialValue(serializeCredentials, raw),
            };
            pairing = {
              protocol: "companion",
              session: await startCompanionPairing(resolvedDevice),
            };
            return {
              paired: false,
              status: "awaiting-next-pin",
              currentProtocol: "airplay",
              nextProtocol: "companion",
              credentials: { ...credentials },
              message:
                "AirPlay paired. Enter the new PIN shown on the Apple TV for Companion pairing.",
            };
          }

          const raw = await finishCompanionPairing(pairing.session, pin, displayName);
          credentials = {
            ...credentials,
            companion: serializeCredentialValue(serializeCredentials, raw),
          };
          pairing = undefined;
          return {
            paired: true,
            status: "ok",
            currentProtocol: "companion",
            credentials: { ...credentials },
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
          pairing = undefined;
          credentials = {
            ...options.credentials,
            identifier: options.identifier,
          };
          return {
            paired: false,
            status:
              message.includes("pin") || message.includes("authentication failed")
                ? "bad-pin"
                : "error",
            currentProtocol: activeProtocol,
            credentials: { ...credentials },
            message:
              message.includes("pin") || message.includes("authentication failed")
                ? "pairing failed; restart with /pair <id> and enter the PIN shown on screen"
                : error instanceof Error
                  ? error.message
                  : String(error),
          };
        }
      },
      close: async () => {
        pairing = undefined;
      },
    };
  }

  async connect(options: CreateAppleTvConnectionOptions): Promise<AppleTvConnection> {
    const module = await loadAtvJs();
    const connect = requireFunction(module, "connect");
    const disconnect = requireFunction(module, "disconnect");
    const isConnected = requireFunction(module, "isConnected");
    const sendKey = requireFunction(module, "sendKey");
    const sendKeyDown = requireFunction(module, "sendKeyDown");
    const sendKeyUp = requireFunction(module, "sendKeyUp");
    const setText = requireFunction(module, "setText");
    const getText = requireFunction(module, "getText");
    const getKeyboardFocusState = requireFunction(module, "getKeyboardFocusState");

    const creds = requireCredentials(options);
    const device = await resolveDevice(module, options);
    const connection = (await connect(device, creds)) as AtvJsConnection;

    return {
      sendKey: async (key) => {
        await sendKey(connection, mapAtvJsKey(key));
      },
      sendKeyDown: async (key) => {
        await sendKeyDown(connection.protocol, mapAtvJsKey(key));
      },
      sendKeyUp: async (key) => {
        await sendKeyUp(connection.protocol, mapAtvJsKey(key));
      },
      inputText: async (text) => {
        await setText(connection, text);
      },
      getText: async () => {
        const value = await getText(connection);
        return typeof value === "string" ? value : undefined;
      },
      getKeyboardFocusState: async () => {
        return (await getKeyboardFocusState(connection)) ? "focused" : "unfocused";
      },
      isConnected: async () => {
        return Boolean(await isConnected(connection));
      },
      disconnect: async () => {
        await disconnect(connection);
      },
    };
  }
}

async function loadAtvJs(): Promise<AtvJsModule> {
  return (await import("@bharper/atv-js")) as AtvJsModule;
}

async function resolveDevice(
  module: AtvJsModule,
  options: CreateAppleTvConnectionOptions | CreateAppleTvPairingOptions,
): Promise<AtvJsDevice> {
  const scan = requireFunction(module, "scan");
  const devices = await scan(3_000);
  if (Array.isArray(devices)) {
    const matched = devices.find((device) => matchesDevice(device as AtvJsDevice, options));
    if (matched) return matched as AtvJsDevice;
  }

  return {
    name: options.name ?? `Apple TV ${options.host}`,
    address: options.host,
    port: DefaultCompanionPort,
    airplayPort: DefaultAirPlayPort,
    identifier: options.identifier ?? options.host,
    model: "",
    properties: {},
  };
}

function matchesDevice(
  device: AtvJsDevice,
  options: CreateAppleTvConnectionOptions | CreateAppleTvPairingOptions,
): boolean {
  return Boolean(
    device.address === options.host ||
    (options.identifier && device.identifier === options.identifier) ||
    (options.name && device.name === options.name),
  );
}

function requireCredentials(options: CreateAppleTvConnectionOptions): AtvJsCredentials {
  if (!options.credentials?.airplay || !options.credentials?.companion) {
    throw new Error("device is not fully paired; run /pair <id> and complete both PIN steps first");
  }
  return {
    airplay: options.credentials.airplay,
    companion: options.credentials.companion,
  };
}

function requireFunction(
  module: AtvJsModule,
  name: string,
): (...args: unknown[]) => Promise<unknown> {
  const fn = module[name];
  if (typeof fn !== "function") {
    throw new Error(`@bharper/atv-js is missing required export ${name}`);
  }
  return fn as (...args: unknown[]) => Promise<unknown>;
}

function requireSyncFunction(module: AtvJsModule, name: string): (...args: unknown[]) => unknown {
  const fn = module[name];
  if (typeof fn !== "function") {
    throw new Error(`@bharper/atv-js is missing required export ${name}`);
  }
  return fn as (...args: unknown[]) => unknown;
}

function normalizeDiscovery(device: AtvJsDevice): AppleTvDiscoveryResult {
  return {
    id: device.identifier || device.address,
    identifier: device.identifier,
    name: device.name,
    host: device.address,
    port: device.port,
    model: device.model,
    addresses: [device.address],
    txt: { ...device.properties },
  };
}

function serializeCredentialValue(
  serializeCredentials: (...args: unknown[]) => unknown,
  value: unknown,
): string {
  if (typeof value === "string") return value;
  const serialized = serializeCredentials(value);
  if (typeof serialized === "string") return serialized;
  throw new Error("Apple TV pairing returned credentials in an unsupported format");
}

function mapAtvJsKey(key: AppleTvKeyName): string {
  return key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
}
