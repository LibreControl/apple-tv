import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppleTvCredentials } from "../bridge/types.js";

export type CliDevice = {
  id: number;
  identifier?: string;
  name: string;
  host: string;
  credentials?: AppleTvCredentials;
};

export type PersistedState = {
  devices: CliDevice[];
};

const stateDir = path.resolve(".librecontrol", "apple-tv");
const statePath = path.join(stateDir, "state.json");

export async function loadState(): Promise<PersistedState> {
  await mkdir(stateDir, { recursive: true });
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as PersistedState;
    return { devices: parsed.devices ?? [] };
  } catch {
    const state = { devices: hostsFromEnv() };
    await saveState(state);
    return state;
  }
}

export async function saveState(state: PersistedState): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function hostsFromEnv(): CliDevice[] {
  const hosts =
    process.env.APPLE_TV_HOSTS?.split(",")
      .map((host) => host.trim())
      .filter(Boolean) ?? [];
  return hosts.map((host, index) => ({
    id: index + 1,
    name: `Apple TV ${index + 1}`,
    host,
  }));
}
