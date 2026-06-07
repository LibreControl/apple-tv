import {
  connect as connectAppleTv,
  disconnect as disconnectAppleTv,
  finishAirPlayPairing,
  finishCompanionPairing,
  getKeyboardFocusState,
  getText,
  isConnected as isAppleTvConnected,
  scan,
  sendKey,
  sendKeyDown,
  sendKeyUp,
  serializeCredentials,
  setText,
  startAirPlayPairing,
  startCompanionPairing,
  type AppleTVDevice as InternalAppleTvDevice,
  type Credentials as InternalAppleTvCredentials,
  type PairingSession as InternalPairingSession,
} from "../vendor/atvjs/index.js";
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
  DiscoverAppleTvOptions,
} from "./types.js";

const DefaultCompanionPort = 49152;
const DefaultAirPlayPort = 7000;

export class AtvJsBridge implements AppleTvBridge {
  async discover(options: DiscoverAppleTvOptions = {}): Promise<AppleTvDiscoveryResult[]> {
    const devices = await scan(options.timeoutMs ?? 5_000);
    return devices.map(normalizeDiscovery);
  }

  async createPairing(options: CreateAppleTvPairingOptions): Promise<AppleTvPairingDriver> {
    let sessions: Array<{ protocol: "airplay" | "companion"; session: InternalPairingSession }> =
      [];
    let startedProtocols: Array<"airplay" | "companion"> = [];

    return {
      start: async () => {
        if (sessions.length > 0) {
          return {
            serviceName: "apple-tv",
            deviceName: options.name,
            protocols: startedProtocols,
          };
        }

        const device = await resolveDevice(options);
        const nextSessions: Array<{
          protocol: "airplay" | "companion";
          session: InternalPairingSession;
        }> = [];

        nextSessions.push({ protocol: "airplay", session: await startAirPlayPairing(device) });
        nextSessions.push({ protocol: "companion", session: await startCompanionPairing(device) });

        sessions = nextSessions;
        startedProtocols = nextSessions.map((entry) => entry.protocol);

        return {
          serviceName: "apple-tv",
          deviceName: device.name,
          protocols: startedProtocols,
        };
      },
      submitPin: async (pin) => {
        const credentials: AppleTvCredentials = {
          ...options.credentials,
          identifier: options.identifier,
        };
        const results: AppleTvPairingResult[] = [];

        for (const entry of sessions) {
          results.push(
            await finishPairing(entry.protocol, entry.session, pin, credentials, options.name),
          );
        }

        return mergePairingResults(results, credentials);
      },
      close: async () => {
        sessions = [];
        startedProtocols = [];
      },
    };
  }

  async connect(options: CreateAppleTvConnectionOptions): Promise<AppleTvConnection> {
    const device = await resolveDevice(options);
    const credentials = requireCredentials(options);
    const connection = await connectAppleTv(device, credentials);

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
        return (await getText(connection)) ?? undefined;
      },
      getKeyboardFocusState: async () => {
        return (await getKeyboardFocusState(connection)) ? "focused" : "unfocused";
      },
      isConnected: async () => {
        return isAppleTvConnected(connection);
      },
      disconnect: async () => {
        disconnectAppleTv(connection);
      },
    };
  }
}

async function finishPairing(
  protocol: "airplay" | "companion",
  session: InternalPairingSession,
  pin: string,
  credentials: AppleTvCredentials,
  deviceName?: string,
): Promise<AppleTvPairingResult> {
  try {
    const raw =
      protocol === "airplay"
        ? await finishAirPlayPairing(session, pin, deviceName)
        : await finishCompanionPairing(session, pin, deviceName);
    credentials[protocol] = serializeCredentials(raw);
    return { paired: true, status: "ok", credentials: { ...credentials } };
  } catch (error) {
    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    return {
      paired: false,
      status: message.includes("pin") ? "bad-pin" : "error",
      credentials: { ...credentials },
    };
  }
}

async function resolveDevice(
  options: CreateAppleTvConnectionOptions | CreateAppleTvPairingOptions,
): Promise<InternalAppleTvDevice> {
  const discovered = await scan(3_000);
  const match = discovered.find((device) => matchesDevice(device, options));
  if (match) return match;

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
  device: InternalAppleTvDevice,
  options: CreateAppleTvConnectionOptions | CreateAppleTvPairingOptions,
): boolean {
  return Boolean(
    device.address === options.host ||
    (options.identifier && device.identifier === options.identifier) ||
    (options.name && device.name === options.name),
  );
}

function normalizeDiscovery(device: InternalAppleTvDevice): AppleTvDiscoveryResult {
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

function requireCredentials(options: CreateAppleTvConnectionOptions): InternalAppleTvCredentials {
  if (!options.credentials?.airplay || !options.credentials?.companion) {
    throw new Error("Apple TV connection requires both airplay and companion credentials");
  }
  return {
    airplay: options.credentials.airplay,
    companion: options.credentials.companion,
  };
}

function mergePairingResults(
  results: AppleTvPairingResult[],
  credentials: AppleTvCredentials,
): AppleTvPairingResult {
  if (results.length === 0) {
    return { paired: false, status: "unknown", credentials };
  }
  if (results.every((result) => result.paired)) {
    return { paired: true, status: "ok", credentials };
  }
  return (
    results.find((result) => !result.paired) ?? { paired: false, status: "unknown", credentials }
  );
}

function mapAtvJsKey(key: AppleTvKeyName): string {
  return key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
}
