import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const stateModule = new URL("../src/cli/state.ts", import.meta.url).href;
const fixture = {
  devices: [
    {
      id: 1,
      name: "Permission fixture TV",
      host: "127.0.0.1",
      credentials: {
        airplay: "plaintext-airplay-permission-test-fixture",
        companion: "plaintext-companion-permission-test-fixture",
      },
    },
  ],
};

async function runState(directory: string, script: string): Promise<void> {
  await execFileAsync(
    process.execPath,
    [
      "--import",
      tsx,
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
       import { open } from "node:fs/promises";
       import { loadState, saveState } from ${JSON.stringify(stateModule)};
       const fixture = ${JSON.stringify(fixture)};
       process.umask(0o022);
       ${script}`,
    ],
    { cwd: directory, env: { ...process.env, APPLE_TV_HOSTS: "" }, timeout: 10_000 },
  );
}

it.skipIf(process.platform === "win32").each(["load", "save"] as const)(
  "creates private state directories and files through %s",
  async (operation) => {
    const directory = await mkdtemp(path.join(tmpdir(), "apple-tv-state-permissions-"));
    try {
      await runState(
        directory,
        operation === "load"
          ? "assert.deepEqual(await loadState(), { devices: [] });"
          : "await saveState(fixture);",
      );
      const stateDirectory = path.join(directory, ".librecontrol", "apple-tv");
      expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(stateDirectory, "state.json"))).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(path.join(stateDirectory, "state.json"), "utf8"))).toEqual(
        operation === "load" ? { devices: [] } : fixture,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

it.skipIf(process.platform === "win32").each(["load", "save"] as const)(
  "repairs existing permissions before %s without losing credentials",
  async (operation) => {
    const directory = await mkdtemp(path.join(tmpdir(), "apple-tv-state-permissions-"));
    const stateDirectory = path.join(directory, ".librecontrol", "apple-tv");
    const statePath = path.join(stateDirectory, "state.json");
    try {
      await mkdir(stateDirectory, { recursive: true });
      await writeFile(statePath, JSON.stringify(fixture));
      await chmod(stateDirectory, 0o755);
      await chmod(statePath, 0o644);
      await runState(
        directory,
        operation === "load"
          ? "assert.deepEqual(await loadState(), fixture);"
          : 'fixture.devices[0].name = "Updated fixture TV"; await saveState(fixture);',
      );
      expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(statePath)).mode & 0o777).toBe(0o600);
      const persisted = JSON.parse(await readFile(statePath, "utf8"));
      expect(persisted.devices[0].credentials).toEqual(fixture.devices[0].credentials);
      expect(persisted.devices[0].name).toBe(
        operation === "load" ? "Permission fixture TV" : "Updated fixture TV",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

it.skipIf(process.platform === "win32").each(["load", "save"] as const)(
  "propagates file chmod failure during %s without replacing existing state",
  async (operation) => {
    const directory = await mkdtemp(path.join(tmpdir(), "apple-tv-state-permissions-"));
    const stateDirectory = path.join(directory, ".librecontrol", "apple-tv");
    const statePath = path.join(stateDirectory, "state.json");
    const original = JSON.stringify(fixture);
    try {
      await mkdir(stateDirectory, { recursive: true });
      await writeFile(statePath, original);
      await runState(
        directory,
        `const handle = await open(".librecontrol/apple-tv/state.json", "r");
        const prototype = Object.getPrototypeOf(handle);
        await handle.close();
        prototype.chmod = async () => {
          throw Object.assign(new Error("Injected chmod denial"), { code: "EACCES" });
        };
        await assert.rejects(
          () => ${operation === "load" ? "loadState()" : "saveState({ devices: [] })"},
          { code: "EACCES" },
        );`,
      );
      expect(await readFile(statePath, "utf8")).toBe(original);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
