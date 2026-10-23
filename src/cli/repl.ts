#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { PairingClient } from "../client/PairingClient.js";
import { RemoteClient } from "../client/RemoteClient.js";
import { CanonicalRemoteKeyNames, normalizeRemoteKeyName } from "../codec/remote.js";
import { discoverAppleTv } from "../discovery/mdns.js";
import { loadState, saveState, type CliDevice } from "./state.js";

type Session = {
  selected?: CliDevice;
  pairing?: PairingClient;
  remote?: RemoteClient;
  capture: boolean;
  voiceActive: boolean;
};

const keyAliases = new Set(CanonicalRemoteKeyNames);

async function main(): Promise<void> {
  const state = await loadState();
  const session: Session = { capture: false, voiceActive: false };
  const rl = readline.createInterface({ input, output, prompt: "apple-tv> " });
  let closed = false;
  rl.on("close", () => {
    closed = true;
  });

  try {
    printHelp();
    rl.prompt();

    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed === "/exit" || trimmed === "exit" || trimmed === "/quit" || trimmed === "quit") {
        rl.close();
        break;
      }
      try {
        if (trimmed) {
          await runCommand(trimmed, state.devices, session);
          await saveState(state);
        }
      } catch (error) {
        console.error(error instanceof Error ? error.message : error);
      }
      if (closed) break;
      rl.prompt();
    }
  } finally {
    rl.close();
    await session.pairing?.close();
    await session.remote?.close();
  }
}

async function runCommand(line: string, devices: CliDevice[], session: Session): Promise<void> {
  const [command, ...args] = line.split(" ");
  const slash = command?.startsWith("/") ? command.slice(1) : command;
  if (!slash) return;

  if (slash === "help") return printHelp();
  if (slash === "devices") return printDevices(devices);
  if (slash === "status") {
    console.log({
      selected: session.selected
        ? {
            id: session.selected.id,
            identifier: session.selected.identifier,
            name: session.selected.name,
            host: session.selected.host,
            paired: Boolean(
              session.selected.credentials?.airplay && session.selected.credentials?.companion,
            ),
          }
        : undefined,
      connected: Boolean(session.remote),
      pairing: Boolean(session.pairing),
      voiceActive: session.voiceActive,
    });
    return;
  }

  if (slash === "scan") {
    const found = await discoverAppleTv();
    const added = mergeDiscoveredDevices(devices, found);
    console.log(`found ${found.length} device${found.length === 1 ? "" : "s"}; added ${added}`);
    printDevices(devices);
    return;
  }

  if (slash === "add") {
    const host = args[0];
    if (!host) throw new Error("usage: /add <host> [name]");
    const device = {
      id: nextId(devices),
      host,
      name: args.slice(1).join(" ") || `Apple TV ${devices.length + 1}`,
    };
    devices.push(device);
    console.log(`added [${device.id}] ${device.name} ${device.host}`);
    return;
  }

  if (slash === "pair") {
    const device = requireDevice(devices, args[0]);
    session.selected = device;
    session.pairing = new PairingClient({
      host: device.host,
      identifier: device.identifier,
      name: device.name,
      credentials: device.credentials,
    });
    const handshake = await session.pairing.start();
    console.log(
      `pairing with ${device.name} via ${handshake.protocols.join(", ")}; enter the PIN with /code <pin>`,
    );
    return;
  }

  if (slash === "code") {
    if (!session.pairing || !session.selected) throw new Error("start with /pair <id>");
    const result = await session.pairing.submitCode(args.join(""));
    if (result.credentials) session.selected.credentials = result.credentials;
    if (result.status === "awaiting-next-pin") {
      console.log(
        result.message ?? "first pairing step completed; enter the next PIN with /code <pin>",
      );
      return;
    }
    console.log(
      result.paired
        ? `paired ${session.selected.name}`
        : (result.message ?? `pairing failed: ${result.status}`),
    );
    await session.pairing.close();
    session.pairing = undefined;
    return;
  }

  if (slash === "connect") {
    const device = requireDevice(devices, args[0]);
    session.selected = device;
    session.remote = new RemoteClient({
      host: device.host,
      identifier: device.identifier,
      name: device.name,
      credentials: device.credentials,
    });
    session.remote.on("sent", (message) => {
      if (session.capture) console.log("client>", message);
    });
    await session.remote.connect();
    console.log(`connected ${device.name}`);
    return;
  }

  if (slash === "reconnect") {
    if (!session.selected) throw new Error("no selected device");
    await session.remote?.close();
    session.remote = new RemoteClient({
      host: session.selected.host,
      identifier: session.selected.identifier,
      name: session.selected.name,
      credentials: session.selected.credentials,
    });
    session.remote.on("sent", (message) => {
      if (session.capture) console.log("client>", message);
    });
    await session.remote.connect();
    console.log(`reconnected ${session.selected.name}`);
    return;
  }

  if (slash === "disconnect") {
    await session.remote?.close();
    session.remote = undefined;
    console.log("disconnected");
    return;
  }

  if (slash === "text") {
    await requireRemote(session).text(args.join(" "));
    console.log("sent text");
    return;
  }

  if (slash === "assistant") {
    await requireRemote(session).assistant();
    console.log("sent assistant");
    return;
  }

  if (slash === "voice") {
    const action = args[0];
    if (action === "start") {
      await requireRemote(session).voiceBegin();
      session.voiceActive = true;
      console.log("voice started");
    } else if (action === "stop") {
      await requireRemote(session).voiceEnd();
      session.voiceActive = false;
      console.log("voice stopped");
    } else if (action === "pcm") {
      const file = args[1];
      if (!file) throw new Error("usage: /voice pcm <pcm-file>");
      const samples = await readFile(file);
      await requireRemote(session).voiceStreamPcm(samples);
      console.log(`voice streamed ${samples.length} bytes`);
    } else if (action === "wav") {
      const file = args[1];
      if (!file) throw new Error("usage: /voice wav <wav-file>");
      const samples = extractWavPcm(await readFile(file));
      await requireRemote(session).voiceStreamPcm(samples);
      console.log(`voice streamed ${samples.length} bytes`);
    } else {
      throw new Error("usage: /voice start|stop|pcm <pcm-file>|wav <wav-file>");
    }
    return;
  }

  if (slash === "capture") {
    const action = args[0];
    session.capture = action === "start" ? true : action === "stop" ? false : session.capture;
    console.log(`capture ${session.capture ? "on" : "off"}`);
    return;
  }

  if (slash === "tap") {
    const [key = "", delayRaw = "80"] = args;
    await requireRemote(session).commandDownUp(normalizeRemoteKeyName(key), Number(delayRaw));
    console.log(`tapped ${key}`);
    return;
  }

  if (slash === "spam") {
    const [key = "", countRaw = "1", delayRaw = "0"] = args;
    await spam(requireRemote(session), key, Number(countRaw), Number(delayRaw));
    return;
  }

  if (slash === "sequence") {
    const [sequence = "", delayRaw = "100"] = args;
    const keys = sequence.split(",").filter(Boolean);
    for (const [index, key] of keys.entries()) {
      await requireRemote(session).commandDownUp(normalizeRemoteKeyName(key));
      if (index < keys.length - 1) await delay(Number(delayRaw));
    }
    console.log(`sent sequence ${sequence}`);
    return;
  }

  if (slash === "matrix") {
    for (const key of keyAliases) {
      await requireRemote(session).commandDownUp(key);
      await delay(50);
    }
    console.log(`sent ${keyAliases.size} commands`);
    return;
  }

  if (slash === "stress") {
    const count = Number(args[0] ?? "1000");
    const keys = [...keyAliases];
    for (let index = 0; index < count; index += 1) {
      await requireRemote(session).commandDownUp(keys[index % keys.length]!);
      await delay(25);
    }
    console.log(`stress complete: ${count} commands`);
    return;
  }

  if (keyAliases.has(normalizeRemoteKeyName(slash))) {
    await requireRemote(session).commandDownUp(normalizeRemoteKeyName(slash));
    console.log(`sent ${slash}`);
    return;
  }

  throw new Error(`unknown command /${slash}; try /help`);
}

function requireDevice(devices: CliDevice[], value?: string): CliDevice {
  const id = Number(value);
  const device = devices.find((entry) => entry.id === id);
  if (!device) throw new Error(`unknown device id: ${value}`);
  return device;
}

function requireRemote(session: Session): RemoteClient {
  if (!session.remote) throw new Error("connect first with /connect <id>");
  return session.remote;
}

function printHelp(): void {
  console.log(`
  /scan
  /devices
  /add <host> [name]
  /pair <id>
  /code <code>
  /connect <id>
  /home /back /up /down /left /right /select /playPause /volumeUp /volumeDown /power /assistant /search
  /text <value>
  /voice start|stop|pcm <pcm-file>|wav <wav-file>
  /tap <key> [holdMs]
  /spam <key> <count> <delayMs>
  /sequence <comma-separated-keys> <delayMs>
  /matrix
  /stress <count>
  /capture start|stop
  /status
  /disconnect | /reconnect
  /exit
`);
}

async function spam(
  remote: RemoteClient,
  key: string,
  count: number,
  delayMs: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await remote.commandDownUp(normalizeRemoteKeyName(key));
    await delay(delayMs);
  }
  console.log(`sent ${count}x ${key}`);
}

async function delay(ms: number): Promise<void> {
  if (ms > 0) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function extractWavPcm(wav: Uint8Array): Uint8Array {
  const input = Buffer.from(wav);
  if (input.toString("ascii", 0, 4) !== "RIFF" || input.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("expected a WAV file");
  }

  let offset = 12;
  let format:
    | {
        channels: number;
        sampleRate: number;
        bitsPerSample: number;
      }
    | undefined;
  while (offset + 8 <= input.length) {
    const id = input.toString("ascii", offset, offset + 4);
    const size = input.readUInt32LE(offset + 4);
    const start = offset + 8;

    if (id === "fmt ") {
      const audioFormat = input.readUInt16LE(start);
      const channels = input.readUInt16LE(start + 2);
      const sampleRate = input.readUInt32LE(start + 4);
      const bitsPerSample = input.readUInt16LE(start + 14);
      if (audioFormat !== 1) {
        throw new Error("expected PCM WAV audio");
      }
      format = { channels, sampleRate, bitsPerSample };
    } else if (id === "data") {
      if (!format) {
        throw new Error("WAV file is missing format metadata");
      }
      return convertPcmToAppleTvVoiceFormat(input.subarray(start, start + size), format);
    }

    offset = start + size + (size % 2);
  }

  throw new Error("WAV file is missing PCM data");
}

function convertPcmToAppleTvVoiceFormat(
  pcm: Uint8Array,
  format: { channels: number; sampleRate: number; bitsPerSample: number },
): Uint8Array {
  if (format.bitsPerSample !== 16) {
    throw new Error("expected 16-bit PCM WAV audio");
  }
  if (format.channels < 1 || format.channels > 2) {
    throw new Error("expected mono or stereo PCM WAV audio");
  }

  const source = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const monoSamples = toMonoSamples(source, format.channels);

  if (format.sampleRate === 16_000) {
    return new Uint8Array(monoSamples.buffer.slice(0));
  }
  if (format.sampleRate === 8_000) {
    return new Uint8Array(upsample8kTo16k(monoSamples).buffer);
  }

  throw new Error("expected 8 kHz or 16 kHz PCM WAV audio");
}

function toMonoSamples(source: Int16Array, channels: number): Int16Array {
  if (channels === 1) return new Int16Array(source);

  const output = new Int16Array(Math.floor(source.length / channels));
  for (let index = 0; index < output.length; index += 1) {
    const left = source[index * channels] ?? 0;
    const right = source[index * channels + 1] ?? 0;
    output[index] = Math.round((left + right) / 2);
  }
  return output;
}

function upsample8kTo16k(source: Int16Array): Int16Array {
  if (source.length === 0) return new Int16Array();

  const output = new Int16Array(source.length * 2);
  for (let index = 0; index < source.length; index += 1) {
    const current = source[index]!;
    const next = source[index + 1] ?? current;
    output[index * 2] = current;
    output[index * 2 + 1] = Math.round((current + next) / 2);
  }
  return output;
}

function printDevices(devices: CliDevice[]): void {
  if (devices.length === 0) {
    console.log("no devices; use /add <host> [name] or set APPLE_TV_HOSTS=ip1,ip2");
    return;
  }
  for (const device of devices) {
    console.log(
      `[${device.id}] ${device.name} ${device.host}${device.credentials ? " paired" : ""}`,
    );
  }
}

function mergeDiscoveredDevices(
  devices: CliDevice[],
  found: Awaited<ReturnType<typeof discoverAppleTv>>,
): number {
  let added = 0;
  for (const entry of found) {
    const existing = devices.find(
      (device) => device.host === entry.host || device.identifier === entry.identifier,
    );
    if (existing) {
      existing.name = entry.name;
      existing.host = entry.host;
      existing.identifier = entry.identifier;
      continue;
    }
    devices.push({
      id: nextId(devices),
      identifier: entry.identifier,
      name: entry.name,
      host: entry.host,
    });
    added += 1;
  }
  return added;
}

function nextId(devices: CliDevice[]): number {
  return devices.reduce((max, device) => Math.max(max, device.id), 0) + 1;
}

void main();
