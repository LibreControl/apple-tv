import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  createRtiClearTextPayload,
  createRtiInputTextPayload,
  readKeyboardSession,
} from "../codec/bplist.js";
import { decodeOpack, encodeOpack, opackFloat } from "../codec/opack.js";
import {
  discoverDevices,
  resolveDevice,
  type NativeDevice,
  type NativeDiscoveryTransport,
} from "../discovery/native.js";
import { createAirplayPairing } from "../protocol/airplay.js";
import {
  parseCredentials,
  startPairing,
  verifyPairing,
  type PairingExchange,
  type PairingSession,
} from "../protocol/auth.js";
import { CompanionConnection, record } from "../protocol/companion.js";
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

const HidCodes: Partial<Record<AppleTvKeyName, number>> = {
  up: 1,
  down: 2,
  left: 3,
  right: 4,
  menu: 5,
  topMenu: 5,
  select: 6,
  home: 7,
  homeHold: 7,
  volumeUp: 8,
  volumeDown: 9,
  search: 10,
  power: 12,
  playPause: 14,
};
const MediaCodes: Partial<Record<AppleTvKeyName, number>> = {
  play: 1,
  pause: 2,
  next: 3,
  previous: 4,
};
const VoiceChunkSize = 640;

export class NativeAppleTvBridge implements AppleTvBridge {
  constructor(private readonly discoveryTransport?: NativeDiscoveryTransport) {}

  async discover(options: DiscoverAppleTvOptions = {}): Promise<AppleTvDiscoveryResult[]> {
    return (await discoverDevices(options.timeoutMs, this.discoveryTransport)).map((device) => ({
      id: device.identifier || device.address,
      identifier: device.identifier,
      name: device.name,
      host: device.address,
      port: device.port,
      model: device.model,
      addresses: device.addresses,
      txt: { ...device.properties },
    }));
  }

  async createPairing(options: CreateAppleTvPairingOptions): Promise<AppleTvPairingDriver> {
    let active: { protocol: "airplay" | "companion"; session: PairingSession } | undefined;
    let device: NativeDevice | undefined;
    let credentials: AppleTvCredentials = {
      ...options.credentials,
      identifier: options.identifier,
    };
    const name = options.name ?? "librecontrol-apple-tv";
    return {
      start: async () => {
        device ??= await resolveDevice(options, this.discoveryTransport);
        active ??= {
          protocol: "airplay",
          session: await createAirplayPairing(device.address, device.airplayPort, name),
        };
        return {
          serviceName: "apple-tv",
          deviceName: device.name,
          protocols: ["airplay", "companion"],
        };
      },
      submitPin: async (pin) => {
        if (!active || !device) throw new Error("pairing has not been started");
        const current = active;
        try {
          const credential = await current.session.finish(pin);
          await current.session.close();
          credentials = { ...credentials, [current.protocol]: credential };
          active = undefined;
          if (current.protocol === "airplay") {
            const connection = new CompanionConnection(device.address, device.port);
            try {
              await connection.connect();
              active = {
                protocol: "companion",
                session: await startPairing(
                  pairingExchange(connection, false),
                  () => connection.close(),
                  "companion",
                  name,
                ),
              };
            } catch (error) {
              await connection.close();
              throw error;
            }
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
          return {
            paired: true,
            status: "ok",
            currentProtocol: "companion",
            credentials: { ...credentials },
          };
        } catch (error) {
          await current.session.close();
          if (active && active !== current) await active.session.close();
          active = undefined;
          credentials = { ...options.credentials, identifier: options.identifier };
          const message = error instanceof Error ? error.message : String(error);
          const badPin = /pin|authentication failed/i.test(message);
          return {
            paired: false,
            status: badPin ? "bad-pin" : "error",
            currentProtocol: current.protocol,
            credentials: { ...credentials },
            message: badPin
              ? "pairing failed; restart with /pair <id> and enter the PIN shown on screen"
              : message,
          };
        }
      },
      close: async () => {
        const session = active;
        active = undefined;
        await session?.session.close();
      },
    };
  }

  async connect(options: CreateAppleTvConnectionOptions): Promise<AppleTvConnection> {
    if (!options.credentials?.airplay || !options.credentials.companion) {
      throw new Error(
        "device is not fully paired; run /pair <id> and complete both PIN steps first",
      );
    }
    const credential = options.credentials.companion;
    const credentials = parseCredentials(credential);
    const device = await resolveDevice(options, this.discoveryTransport);
    const protocol = new CompanionConnection(device.address, device.port);
    try {
      await protocol.connect();
      const { writeKey, readKey } = await verifyPairing(
        pairingExchange(protocol, true),
        credential,
        "companion",
      );
      protocol.enableEncryption(writeKey, readKey);
      const source = (options.identifier ?? options.host ?? credentials.clientId.toString("hex"))
        .replace(/[^a-fA-F0-9]/g, "")
        .toLowerCase();
      await protocol.sendCommand("_systemInfo", {
        _bf: 0,
        _cf: 512,
        _clFl: 128,
        _i: source.length >= 12 ? source.slice(0, 12) : source.padEnd(12, "0") || "cafecafecaf0",
        _idsID: credentials.clientId,
        _pubID: "FF:70:79:61:74:76",
        _sf: 256,
        _sv: "170.18",
        model: "iPhone10,6",
        name: "librecontrol-apple-tv",
      });
      await protocol.sendCommand("_touchStart", {
        _height: opackFloat(1000),
        _tFl: 0,
        _width: opackFloat(1000),
      });
      await protocol.sendCommand("_sessionStart", {
        _srvT: "com.apple.tvremoteservices",
        _sid: randomInt(0xffffffff),
      });
      await protocol.sendCommand("TVRCSessionStart", { ProtocolVersionKey: "1.2" });
      await protocol.sendCommand("_tiStart", {});
      await protocol.sendCommand("FetchAttentionState", {}).catch(() => undefined);
      await protocol.sendEvent("_interest", { _regEvents: ["_iMC"] });
    } catch (error) {
      await protocol.close();
      throw error;
    }

    let voiceSessionActive = false;
    let voiceElapsedMs = 0;
    const keyboard = async () => {
      await protocol.sendCommand("_tiStop", {});
      const response = await protocol.sendCommand("_tiStart", {});
      const content = response._c === undefined ? {} : record(response._c);
      return Buffer.isBuffer(content._tiD) ? readKeyboardSession(content._tiD) : undefined;
    };
    return {
      sendKey: async (key) => {
        if (key === "search") return triggerSiri(protocol);
        const media = MediaCodes[key];
        if (media !== undefined) {
          await protocol.sendCommand("_mcc", { _mcc: media });
          return;
        }
        if (key === "skipForward" || key === "skipBackward") {
          await protocol.sendCommand("_mcc", {
            _mcc: 7,
            _skpS: key === "skipForward" ? 10 : opackFloat(-10),
          });
          return;
        }
        await sendHid(protocol, key, 1);
        if (key === "homeHold") await delay(1000);
        await sendHid(protocol, key, 2);
      },
      sendKeyDown: async (key) => {
        await sendHid(protocol, key, 1);
      },
      sendKeyUp: async (key) => {
        await sendHid(protocol, key, 2);
      },
      assistant: async () => {
        await triggerSiri(protocol);
      },
      voiceStart: async () => {
        await triggerSiri(protocol);
        await protocol.sendCommand("_siriStart", {});
        voiceSessionActive = true;
        voiceElapsedMs = 0;
      },
      voiceStop: async () => {
        await protocol.sendCommand("_siriStop", {});
        voiceSessionActive = false;
        voiceElapsedMs = 0;
      },
      voiceStreamPcm: async (samples) => {
        if (!voiceSessionActive)
          throw new Error("Apple TV voice session has not started; run /voice start first");
        for (let offset = 0; offset < samples.length; offset += VoiceChunkSize) {
          if (!voiceSessionActive) throw new Error("Apple TV voice session has stopped");
          const chunk = Buffer.from(
            samples.buffer,
            samples.byteOffset + offset,
            Math.min(VoiceChunkSize, samples.length - offset),
          );
          await protocol.sendEvent("_siA", {
            3: chunk,
            4: voiceElapsedMs,
            5: [{ 1: chunk.length, 2: 0 }],
          });
          voiceElapsedMs += Math.max(1, Math.round(chunk.length / 32));
          await delay(20);
        }
      },
      inputText: async (text) => {
        const session = await keyboard();
        if (!session) return;
        await protocol.sendEvent("_tiC", {
          _tiV: 1,
          _tiD: createRtiClearTextPayload(session.sessionUuid),
        });
        if (text)
          await protocol.sendEvent("_tiC", {
            _tiV: 1,
            _tiD: createRtiInputTextPayload(session.sessionUuid, text),
          });
      },
      getText: async () => (await keyboard())?.text,
      getKeyboardFocusState: async () => ((await keyboard()) ? "focused" : "unfocused"),
      isConnected: async () => protocol.isConnected,
      disconnect: async () => {
        voiceSessionActive = false;
        await protocol.close();
      },
    };
  }
}

function pairingExchange(connection: CompanionConnection, verify: boolean): PairingExchange {
  let first = true;
  return async (payload) => {
    const initial = first;
    first = false;
    const frameType = verify ? (initial ? 5 : 6) : initial ? 3 : 4;
    const envelope = verify
      ? initial
        ? { _pd: payload, _auTy: 4 }
        : { _pd: payload }
      : { _pd: payload, _pwTy: 1 };
    const response = record(
      decodeOpack(await connection.exchange(frameType, encodeOpack(envelope))),
    );
    if (!Buffer.isBuffer(response._pd))
      throw new Error("Companion pairing response is missing pairing data");
    return response._pd;
  };
}

async function sendHid(
  protocol: CompanionConnection,
  key: AppleTvKeyName,
  state: 1 | 2,
): Promise<void> {
  const code = HidCodes[key];
  if (code === undefined) throw new Error(`Apple TV key ${key} does not support HID press/release`);
  await protocol.sendCommand("_hidC", { _hBtS: state, _hidC: code });
}

async function triggerSiri(protocol: CompanionConnection): Promise<void> {
  await sendHid(protocol, "search", 1);
  await delay(900);
  await sendHid(protocol, "search", 2);
}
