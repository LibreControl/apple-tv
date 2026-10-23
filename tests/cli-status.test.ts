import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("does not expose saved pairing keys through CLI status", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "apple-tv-status-"));
  const airplay = "private-airplay-regression-sentinel";
  const companion = "private-companion-regression-sentinel";
  try {
    const stateDirectory = path.join(directory, ".librecontrol", "apple-tv");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(
      path.join(stateDirectory, "state.json"),
      JSON.stringify({
        devices: [
          { id: 1, name: "Status test TV", host: "127.0.0.1", credentials: { airplay, companion } },
        ],
      }),
    );
    const child = spawn(
      fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url)),
      [fileURLToPath(new URL("../src/cli/repl.ts", import.meta.url))],
      { cwd: directory, stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(10_000) },
    );
    let stdout = "";
    let stderr = "";
    let pending = "";
    // Invalid synthetic credentials reject before discovery or opening a network connection.
    const commands = ["/connect 1", "/status", "/exit"];
    try {
      const exit = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
        child.stdout.on("data", (data: Buffer) => {
          const text = data.toString();
          stdout += text;
          pending += text;
          let prompt: number;
          while ((prompt = pending.indexOf("apple-tv> ")) >= 0) {
            pending = pending.slice(prompt + "apple-tv> ".length);
            const command = commands.shift();
            if (command) child.stdin.write(`${command}\n`);
          }
        });
        child.stderr.on("data", (data: Buffer) => {
          stderr += data.toString();
        });
      });
      expect(exit).toBe(0);
      expect(commands).toEqual([]);
      expect(stderr).toContain("Invalid credentials");
      expect(stdout).toContain("Status test TV");
      expect(stdout).toContain("paired: true");
      expect(stdout).not.toContain(airplay);
      expect(stdout).not.toContain(companion);
      expect(stdout).not.toContain("credentials:");
    } finally {
      child.kill();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
