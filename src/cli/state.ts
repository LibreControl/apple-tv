import { chmod, mkdir, open } from "node:fs/promises";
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
  await ensureStateDirectory();
  let file;
  try {
    file = await open(statePath, "r");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return createInitialState();
  }
  let contents: string;
  try {
    if (process.platform !== "win32") await file.chmod(0o600);
    contents = await file.readFile("utf8");
  } finally {
    await file.close();
  }
  try {
    const parsed = JSON.parse(contents) as PersistedState;
    return { devices: parsed.devices ?? [] };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return createInitialState();
  }
}

export async function saveState(state: PersistedState): Promise<void> {
  await ensureStateDirectory();
  // Open without truncating so permission failures cannot overwrite saved credentials.
  const file = await open(statePath, "a", 0o600);
  try {
    if (process.platform !== "win32") await file.chmod(0o600);
    await file.truncate(0);
    await file.writeFile(`${JSON.stringify(state, null, 2)}\n`);
  } finally {
    await file.close();
  }
}

async function ensureStateDirectory(): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(stateDir, 0o700);
}

async function createInitialState(): Promise<PersistedState> {
  const state = { devices: hostsFromEnv() };
  await saveState(state);
  return state;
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
