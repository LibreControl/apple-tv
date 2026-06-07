#!/usr/bin/env node
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { PairingClient } from "../client/PairingClient.js";
import { RemoteClient } from "../client/RemoteClient.js";
import { normalizeRemoteKeyName } from "../codec/remote.js";
import { discoverAppleTv } from "../discovery/mdns.js";
import { loadState, saveState, type CliDevice } from "./state.js";

type Session = {
  selected?: CliDevice;
  pairing?: PairingClient;
  remote?: RemoteClient;
  capture: boolean;
};

async function main(): Promise<void> {
  const state = await loadState();
  const session: Session = { capture: false };
  const rl = readline.createInterface({ input, output, prompt: "apple-tv> " });
  let closed = false;
  rl.on("close", () => {
    closed = true;
  });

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
}

async function runCommand(line: string, devices: CliDevice[], session: Session): Promise<void> {
  const [command, ...args] = line.split(" ");
  const slash = command?.startsWith("/") ? command.slice(1) : command;
  if (!slash) return;

  if (slash === "help") return printHelp();
  if (slash === "devices") return printDevices(devices);
  if (slash === "status") {
    console.log({
      selected: session.selected,
      connected: Boolean(session.remote),
      pairing: Boolean(session.pairing),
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

  if (slash === "sequence") {
    const [sequence = "", delayRaw = "100"] = args;
    for (const key of sequence.split(",").filter(Boolean)) {
      await requireRemote(session).commandDownUp(normalizeRemoteKeyName(key), Number(delayRaw));
    }
    console.log(`sent sequence ${sequence}`);
    return;
  }

  await requireRemote(session).command(normalizeRemoteKeyName(slash));
  console.log(`sent ${slash}`);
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
/code <pin>
/connect <id>
/disconnect
/text <message>
/tap <key> [delay-ms]
/sequence home,down,select [delay-ms]
/capture start|stop
/status
/exit
`);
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
